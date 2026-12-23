// Redeploys the app to AWS ECS: builds each image, pushes it, and restarts its service.
//
//   npm run deploy             both the API and the frontend
//   npm run deploy api         only the API
//   npm run deploy frontend    only the frontend
//   npm run deploy setup       answer the setup questions again
//
// The first run asks which AWS services to use and saves the answers in deploy.local (not committed).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))

const CONFIG_FILE = 'deploy.local'

function fail(message) {
  console.error(`\n${message}`)
  process.exit(1)
}

function read(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
}

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: 'inherit', ...options })
}

function check(command, args, message) {
  try {
    execFileSync(command, args, { stdio: 'ignore' })
  } catch {
    fail(message)
  }
}

async function ask(question) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  const answer = (await prompt.question(question)).trim()
  prompt.close()
  return answer
}

async function choose(question, options) {
  if (options.length === 0) fail(`Nothing found for: ${question}. Check that the region is right.`)
  if (options.length === 1) {
    console.log(`${question}: ${options[0]}`)
    return options[0]
  }
  console.log(`\n${question}`)
  options.forEach((option, i) => console.log(`  ${i + 1}. ${option}`))
  for (;;) {
    const picked = options[Number(await ask('Number: ')) - 1]
    if (picked) return picked
  }
}

async function askUrl(question) {
  for (;;) {
    const answer = (await ask(question)).replace(/\/+$/, '')
    if (/^https?:\/\/[^/\s]+/.test(answer)) return answer
    console.log('Please include http:// or https://')
  }
}

const aws = (region, ...args) => JSON.parse(read('aws', [...args, '--region', region, '--output', 'json']))
const shortName = (arn) => arn.split('/').pop()

function describeService({ region, cluster }, service) {
  return aws(region, 'ecs', 'describe-services', '--cluster', cluster, '--services', service).services[0]
}

function describeTask(config, service) {
  const { taskDefinition } = describeService(config, service)
  return aws(config.region, 'ecs', 'describe-task-definition', '--task-definition', taskDefinition).taskDefinition
}

async function setup() {
  let region = ''
  try {
    region = execFileSync('aws', ['configure', 'get', 'region'], { encoding: 'utf8' }).trim()
  } catch {
    // No default region is configured, so ask for it.
  }
  region = (await ask(`AWS region${region ? ` [${region}]` : ' (such as us-west-1)'}: `)) || region
  if (!region) fail('A region is needed.')

  const clusters = aws(region, 'ecs', 'list-clusters').clusterArns.map(shortName)
  const cluster = await choose('ECS cluster', clusters)
  const services = aws(region, 'ecs', 'list-services', '--cluster', cluster).serviceArns.map(shortName)

  const config = { region, cluster }
  for (const [name, label] of [['api', 'API'], ['frontend', 'frontend']]) {
    const service = await choose(`Which service runs the ${label}?`, services)
    const containers = describeTask(config, service).containerDefinitions.map((c) => c.name)
    config[name] = { service, container: await choose(`Which container is the ${label}?`, containers) }
  }
  config.apiUrl = await askUrl('Public address of the API (such as https://api.example.com): ')

  if (config.api.service === config.frontend.service && config.api.container === config.frontend.container) {
    fail('The API and the frontend cannot be the same container. Nothing was saved.')
  }
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n')
  console.log(`Saved to ${CONFIG_FILE}.\n`)
  return config
}

function buildAndPush(config, name) {
  const { service, container } = config[name]
  const task = describeTask(config, service)
  const image = task.containerDefinitions.find((c) => c.name === container)?.image
  if (!image) fail(`Container ${container} is not in ${service} any more. Run: npm run deploy setup`)
  if (image.includes('@')) {
    fail(`${service} is pinned to one exact image (${image}), so pushing a new one would change nothing.`)
  }
  const registry = image.split('/')[0]
  if (!registry.includes('.dkr.ecr.')) fail(`${image} is not in Amazon ECR, which is all this script supports.`)

  // The registry host looks like 123456789012.dkr.ecr.us-west-1.amazonaws.com
  const password = read('aws', ['ecr', 'get-login-password', '--region', registry.split('.')[3]])
  run('docker', ['login', '--username', 'AWS', '--password-stdin', registry], {
    input: password,
    stdio: ['pipe', 'inherit', 'inherit'],
  })

  const platform = task.runtimePlatform?.cpuArchitecture === 'ARM64' ? 'linux/arm64' : 'linux/amd64'
  const source = name === 'api' ? ['./server'] : ['--build-arg', `VITE_API_URL=${config.apiUrl}`, '.']
  console.log(`\nBuilding the ${name}...`)
  run('docker', ['build', '--platform', platform, '-t', image, ...source])
  console.log(`\nPushing the ${name}...`)
  run('docker', ['push', image])
}

function restart(config, service) {
  const target = ['--cluster', config.cluster, '--service', service]
  const { service: updated } = aws(config.region, 'ecs', 'update-service', ...target, '--force-new-deployment')
  const started = updated.deployments.find((d) => d.status === 'PRIMARY').id

  console.log(`\nRestarting ${service}. This usually takes a few minutes...`)
  const wait = ['ecs', 'wait', 'services-stable', '--cluster', config.cluster, '--services', service]
  try {
    run('aws', [...wait, '--region', config.region])
  } catch {
    fail(`${service} did not become healthy in time. Look at its Events tab in the ECS console.`)
  }
  // ECS can roll back to the old version by itself, and that also counts as stable.
  const current = describeService(config, service).deployments.find((d) => d.status === 'PRIMARY').id
  if (current !== started) fail(`${service} was replaced or rolled back. Look at its Events tab in the ECS console.`)
  console.log(`${service} is running the new version.`)
}

const mode = process.argv[2] ?? 'all'
if (!['all', 'api', 'frontend', 'setup'].includes(mode)) fail('Use: npm run deploy [api | frontend | setup]')

check('aws', ['sts', 'get-caller-identity'], 'The AWS CLI is not installed or not signed in. Try: aws configure')
const config = mode === 'setup' || !existsSync(CONFIG_FILE)
  ? await setup()
  : JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
if (mode === 'setup') process.exit(0)

check('docker', ['info'], 'Docker is not running. Open Docker Desktop and try again.')
const targets = mode === 'all' ? ['api', 'frontend'] : [mode]
if (targets.includes('frontend') && !/^VITE_GOOGLE_MAPS_KEY=\S/m.test(existsSync('.env') ? readFileSync('.env', 'utf8') : '')) {
  fail('Add VITE_GOOGLE_MAPS_KEY to the .env file in the project root first. Address search needs it.')
}

// A task reached by a bare IP address gets a new one on every restart.
const apiHasBareIp = /^https?:\/\/\d+\.\d+\.\d+\.\d+/.test(config.apiUrl)

try {
  if (mode === 'all' && config.api.service === config.frontend.service) {
    targets.forEach((name) => buildAndPush(config, name))
    restart(config, config.api.service)
  } else {
    for (const name of targets) {
      if (name === 'frontend' && mode === 'all' && apiHasBareIp) {
        config.apiUrl = await askUrl(`The API was at ${config.apiUrl}, which changes on restart. Its new address: `)
        writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n')
      }
      buildAndPush(config, name)
      restart(config, config[name].service)
    }
  }
} catch (error) {
  fail(`Stopped: ${error.message}`)
}

if (apiHasBareIp) {
  console.log('\nYour API uses a bare IP address, which changes on each restart. Check that the frontend was built')
  console.log("with the current one, and that the API's FRONTEND_URL matches the frontend's address.")
}
console.log('\nDone.')
