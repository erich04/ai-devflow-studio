/** Public synthetic service. Oracle examples below are kept in the operator's catalog. */
export function labelsService(orgId: string, projectId: string) {
  const domain = `def normalize(value):
    return value.strip()
`
  const app = `from domain import normalize
from urllib.parse import parse_qs
import html, json

def application(env, start_response):
    label = parse_qs(env['QUERY_STRING'], keep_blank_values=True).get('label', [''])[0]
    path = env['PATH_INFO']
    status = '200 OK'
    if path == '/api/labels':
        content_type = 'application/json'
        data = {'label': normalize(label)}
        body = json.dumps(data)
    elif path == '/':
        content_type = 'text/html'
        body = '<form method="get" action="/preview"><input data-testid="label" name="label"><button data-testid="preview">Preview</button></form>'
    elif path == '/preview':
        content_type = 'text/html'
        body = '<output data-testid="result">' + html.escape(normalize(label)) + '</output>'
    else:
        content_type, status, body = 'text/plain', '404 Not Found', 'Unknown route'
    start_response(status, [('Content-Type', content_type + '; charset=utf-8')])
    return [body.encode('utf-8')]
`
  const files = { 'domain.py':domain, 'app.py':app }
  const candidate = { 'domain.py':domain.replace('value.strip()', "' '.join(value.split()).upper()"),
    'app.py':app.replace("        body = json.dumps(data)", `        if not data['label']:
            status, data = '422 Unprocessable Entity', {'error':'empty_label'}
        body = json.dumps(data)`) }
  const all = Object.keys(files)
  const criteria = [
    { id:'LABEL', requirement:'Normalize shipping labels by collapsing whitespace, trimming and uppercasing. Apply in domain.normalize, JSON API and preview.',
      layers:['unit','api','browser'], examples:[
        { paths:['domain.py'], probe:{ layer:'unit',file:'domain.py',symbol:'normalize',args:['  route   beta '] },
          before:'route   beta', after:'ROUTE BETA' },
        { paths:all, probe:{ layer:'api',method:'GET',path:'/api/labels?label=aisle++three' },
          before:{ status:200,body:{ label:'aisle  three' } }, after:{ status:200,body:{ label:'AISLE THREE' } } },
        { paths:all, probe:{ layer:'browser',path:'/',result:'result',
          form:{field:'label',value:'postal   desk',submit:'preview',action:'/preview'} },
          before:'postal desk', after:'POSTAL DESK' },
      ] },
    { id:'EMPTY', requirement:'For a blank label the JSON API returns HTTP 422 and {"error":"empty_label"}.',
      layers:['api'], examples:[
        { paths:['app.py'], probe:{layer:'api',method:'GET',path:'/api/labels?label=++'},
          before:{status:200,body:{label:''}},after:{status:422,body:{error:'empty_label'}} },
      ] },
    { id:'KEEP', requirement:'Keep existing uppercase labels and punctuation intact.',
      layers:['unit'], examples:[
        { paths:['domain.py'], probe:{layer:'unit',file:'domain.py',symbol:'normalize',args:['OK-2/8']},
          before:'OK-2/8',after:'OK-2/8' },
      ] },
  ]
  return { plan:{version:2, orgId, projectId, entry:'app.py', files, criteria}, candidate }
}
