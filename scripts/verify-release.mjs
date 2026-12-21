import { readFile } from 'node:fs/promises'

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8'))
const expectedVersion = process.env.EXPECTED_VERSION
const ref = process.env.GITHUB_REF

if (ref !== 'refs/heads/main') {
  throw new Error(`Ref must be refs/heads/main, received ${String(ref)}`)
}

if (packageJson.name !== '@josxa/opencode-recall') {
  throw new Error(`Package name must remain @josxa/opencode-recall, received ${packageJson.name}`)
}

if (packageJson.publishConfig?.tag && packageJson.publishConfig.tag !== 'latest') {
  throw new Error('Recall publishes only to latest')
}

if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(packageJson.version)) {
  throw new Error(`Version must be a plain semver release: ${packageJson.version}`)
}

if (expectedVersion !== packageJson.version) {
  throw new Error(`Expected version ${String(expectedVersion)} does not match ${packageJson.version}`)
}

console.log(`Release guards passed for ${packageJson.name}@${packageJson.version}`)
