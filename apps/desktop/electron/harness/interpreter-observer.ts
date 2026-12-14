// Observe only the built-in commands selected by regressionObserver. These
// are project-controlled results in the offline sandbox, never approval.
const python = String.raw`
import hashlib, json, os, sys, unittest
root = os.getcwd()

class Observed(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.cases = []
        self.complete = True

    def record(self, test, status):
        name = test._testMethodName
        code = getattr(test, name).__code__
        identity = test.__class__.__module__ + "." + test.__class__.__qualname__ + "." + name
        if len(self.cases) >= 4096:
            self.complete = False
            return
        self.cases.append(dict(file=os.path.relpath(code.co_filename, root),
            id=hashlib.sha256(identity.encode()).hexdigest(), status=status))

    def addSuccess(self, test):
        self.record(test, 'pass')
        super().addSuccess(test)

    def addFailure(self, test, err):
        # A setup/teardown assertion never ran through the selected test body.
        code = getattr(test, test._testMethodName).__code__
        trace = err[2]
        while trace is not None and trace.tb_frame.f_code is not code:
            trace = trace.tb_next
        # Direct assert in the test, or only stdlib unittest frames beneath
        # it. An import or application call can raise AssertionError while
        # evaluating an assertion's arguments, before the check ever runs.
        assertion = err[0] is AssertionError and trace is not None
        while assertion and trace.tb_next is not None:
            trace = trace.tb_next
            assertion = trace.tb_frame.f_globals is vars(unittest.case)
        self.record(test, 'assertion' if assertion else 'invalid')
        super().addFailure(test, err)

    def addSubTest(self, test, subtest, err):
        self.complete = False
        super().addSubTest(test, subtest, err)

result = unittest.main(module=None, argv=['unittest'] + sys.argv[1:],
    testRunner=unittest.TextTestRunner(resultclass=Observed), exit=False).result
complete = result.complete and result.testsRun == len(result.cases) and not (
    result.errors or result.skipped or result.expectedFailures or result.unexpectedSuccesses)
with open(os.path.join(root, report), 'x') as out:
    json.dump(dict(marker=marker, complete=complete, cases=result.cases), out)
sys.exit(0 if result.wasSuccessful() else 1)
`
const ruby = String.raw`
require 'digest/sha2'
require 'json'
require 'pathname'
class StudioReporter < Minitest::AbstractReporter
  ROOT = Pathname.pwd
  def initialize
    super
    @cases = []
    @complete = true
  end

  def record(result)
    if @cases.length >= 4096
      @complete = false
      return
    end
    path = ROOT.join(result.source_location.first).cleanpath
    status = 'invalid'
    failure = result.failures.first
    if result.passed? && result.assertions > 0
      status = 'pass'
    elsif result.failures.length == 1 && failure.instance_of?(Minitest::Assertion) && result.assertions > 0
      # Attribute the failure to the first caller outside Minitest's
      # assertions. A test can have earlier successful assertions and
      # still fail while loading a module or evaluating an argument.
      library = Minitest::Assertions.instance_method(:assert).source_location.first
      frames = failure.backtrace_locations || []
      origin = frames.drop_while { |f| f.path == library }.first
      if origin && origin != frames.first && origin.base_label == result.name && ROOT.join(origin.path).cleanpath == path
        status = 'assertion'
      end
    end
    @cases << {file: path.relative_path_from(ROOT).to_s,
      id: Digest::SHA256.hexdigest([result.klass,result.name].to_json), status: status}
  end

  def report
    File.open(ROOT.join(REPORT), File::WRONLY | File::CREAT | File::EXCL, 0600) do |out|
      out.write(JSON.generate(marker: MARKER, complete: @complete, cases: @cases))
    end
  end
end
module Minitest
  self.extensions << 'studio'
  def self.plugin_studio_init(options)
    self.reporter << StudioReporter.new
  end
end
`
export function interpreterObserver(
  runner: 'unittest' | 'minitest',
  command: string,
  marker: string,
  stem: string,
) {
  const report = stem + '.json'
  if (runner === 'unittest') {
    const module = stem + '.py'
    return {
      module,
      report,
      source: `marker="${marker}"\nreport="${report}"\n` + python,
      command: command.replace('python3 -B -m unittest ', 'python3 -B ' + module + ' '),
    }
  }
  const module = stem + '.rb'
  return {
    module,
    report,
    source:
      `class StudioReporter < Minitest::AbstractReporter\n MARKER="${marker}"\n REPORT="${report}"\nend\n` + ruby,
    command: command.replace(' -e ', ' -r./' + module + ' -e '),
  }
}
