import * as platform from './platform.mjs'


const pass = arg => arg

// Loads a module of Node.js.
// There is no require(name) here on purpose. Bundlers cannot follow a name in a variable and warn about it (#86),
// and in their output it fails (#107).
export default function(name, wrapper = pass) {
	if (!platform.node) return
	try {
		let cjs = typeof module === 'object' ? module : undefined
		let load = cjs && cjs.require ? cjs : undefined
		if (load) return Promise.resolve(wrapper(load.require(name)))
		// Since Node.js 20.16 and 22.3. Works inside of a bundle too.
		if (process.getBuiltinModule) return Promise.resolve(wrapper(process.getBuiltinModule(name)))
		return import(/* webpackIgnore: true */ /* @vite-ignore */ name).then(wrapper)
	} catch(err) {
		console.warn(`Couldn't load ${name}`)
	}
}
