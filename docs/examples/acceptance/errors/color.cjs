const desktop = 'Blue'
const platform = process.argv[2] ?? 'web'

if (platform === 'desktop') {
  console.log(desktop)
} else if (platform === 'web') {
  console.log('Blue')
} else {
  console.log('Unknown platform')
  process.exitCode = 1
}
