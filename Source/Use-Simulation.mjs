import { registerHooks, createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

// The submitted simulation already contains the locked npm dependencies.
// For the tests, resolve just those libraries from the packaged gateway.
// Application code, fixtures, controller logic and SQL still come from Source.
const fromBundle = createRequire(join(process.env.SMARTFARM_TEST_SERVICES, 'gateway', 'package.json'))
const libraries = ['mqtt', 'mqtt-packet', 'ws', './mobile-tools.cjs']
const external = new Map(libraries.map(name => [name, pathToFileURL(fromBundle.resolve(name)).href]))
registerHooks({
  resolve(specifier, context, next) {
    if (!external.has(specifier)) return next(specifier, context)
    return { url: external.get(specifier), shortCircuit: true }
  }
})

