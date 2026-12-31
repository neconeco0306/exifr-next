import {AppSegmentParserBase} from '../parser.mjs'
import {segmentParsers} from '../plugins.mjs'
import {undefinedIfEmpty, hasOwn} from '../util/helpers.mjs'
import {BufferView} from '../util/BufferView.mjs'


const XMP_CORE_HEADER     = 'http://ns.adobe.com/'
const XMP_MAIN_HEADER     = 'http://ns.adobe.com/xap/1.0/'
const XMP_EXTENDED_HEADER = 'http://ns.adobe.com/xmp/extension/'

// 2 bytes for markers + 2 bytes length
const TIFF_HEADER_LENGTH = 4
// Each XMP Extended segment starts with guid, length and offset (of its own, not just the one in TIFF header)
const XMP_EXTENDED_DATA_OFFSET = 79

export default class Xmp extends AppSegmentParserBase {

	static type = 'xmp'
	static multiSegment = true

	static canHandle(chunk, offset) {
		return chunk.getUint8(offset + 1) === 0xE1
			&& chunk.getUint32(offset + 4) === 0x68747470 // 'http'
			&& chunk.getString(offset + 4, XMP_CORE_HEADER.length) === XMP_CORE_HEADER
	}

	static headerLength(chunk, offset) {
		let headerString = chunk.getString(offset + 4, XMP_EXTENDED_HEADER.length)
		if (headerString === XMP_EXTENDED_HEADER)
			return XMP_EXTENDED_DATA_OFFSET
		else
			return TIFF_HEADER_LENGTH + XMP_MAIN_HEADER.length + 1 // 1 for null termination between header and data
	}

	static findPosition(chunk, offset) {
		let seg = super.findPosition(chunk, offset)
		// first is the main XMP, then the extended starts counting from 0.
		// We could determine that the XMP has extension if we looked for 'HasExtendedXMP'
		// but we don't want to read the segment here just yet.
		seg.multiSegment = seg.extended = seg.headerLength === XMP_EXTENDED_DATA_OFFSET
		if (seg.multiSegment) {
			seg.chunkCount  = chunk.getUint8(offset + 72)
			seg.chunkNumber = chunk.getUint8(offset + 76)
			// first and second chunk both have 0 as the chunk number.
			// the true first chunk (the one with <x:xmpme) has zeroes in the last two bytes of the chunk header.
			if (chunk.getUint8(offset + 77) !== 0) seg.chunkNumber++
			// Offset of this part in the whole extended XMP. The main XMP has to stay before the first part.
			seg.position = chunk.getUint32(offset + 75) + 1
		} else {
			// The main XMP segment is not numbered and we can't determine if there's any XMP Extended chunks without
			// parsing and looking for 'HasExtendedXMP'. We don't want to read in this simple due to 1) side effects
			// and 2) chunked reader. For now we can only tell "there's a possibility of more chunks"
			seg.chunkCount  = Infinity
			seg.chunkNumber = -1
		}
		return seg
	}

	static handleMultiSegments(allSegments) {
		// Joined as bytes and not as strings, because a part can end in the middle of a character.
		let length = 0
		for (let seg of allSegments) length += seg.chunk.byteLength
		let joined = new Uint8Array(length)
		let offset = 0
		for (let seg of allSegments) {
			joined.set(seg.chunk.toUint8(), offset)
			offset += seg.chunk.byteLength
		}
		return new BufferView(joined).getString()
	}

	// WARNING: XMP as IFD0 tag in TIFF can be either Uint8Array or string.
	// We need to be ready to accept any input data and turn it into string.
	normalizeInput(input) {
		return typeof input === 'string'
			? input
			: BufferView.from(input).getString()
	}

	// warning: The content may or may not be wrapped into <?xpacket.
	// So far i've seen all of these:
	// '<?xpacket><x:xmpmeta><rdf:RDF>'
	// '<?xpacket><rdf:RDF>'
	// '<x:xmpmeta><rdf:RDF>'

	parse(xmpString = this.chunk) {
		if (!this.localOptions.parse)
			return xmpString
		xmpString = idNestedTags(xmpString)
		let tags
		budget = Math.max(MIN_BUDGET, xmpString.length * 64)
		try {
			tags = XmlTag.findAll(xmpString, 'rdf', 'Description')
			if (tags.length === 0)
				tags.push(new XmlTag('rdf', 'Description', undefined, xmpString))
		} finally {
			budget = Infinity
		}
		let xmp = {}
		let namespace
		for (let tag of tags) {
			for (let prop of tag.properties) {
				if (!isSafeKey(prop.ns)) continue
				namespace = getNamespace(prop.ns, xmp)
				assignToObject(prop, namespace)
			}
		}
		return pruneObject(xmp)
	}

	assignToOutput(root, xmp) {
		if (!this.localOptions.parse) {
			// xmp is not parsed, we include the string into output as is
			root.xmp = xmp
		} else {
			// properties are grouped into separate namespace objects
			// XMP TIFF namespace is merged into IFD0 block of TIFF segment
			// XMP EXIF namespace is merged into EXIF block of TIFF segment
			// All other namespaces are assigned
			for (let [ns, nsObject] of Object.entries(xmp)) {
				switch (ns) {
					case 'tiff':
						this.assignObjectToOutput(root, 'ifd0', nsObject)
						break
					case 'exif':
						this.assignObjectToOutput(root, 'exif', nsObject)
						break
					case 'xmlns':
						// XMLNS attributes aren't links but namespace identifiers in the URI form.
						// TLDR: It's a useless bullshit. Don't need it. Get over it.
						break
					default:
						this.assignObjectToOutput(root, ns, nsObject)
						break
				}
			}
		}
	}

}


// removes undefined properties and empty objects
function pruneObject(object) {
	let val
	for (let key in object) {
		val = object[key] = undefinedIfEmpty(object[key])
		if (val === undefined)
			delete object[key]
	}
	return undefinedIfEmpty(object)
}

segmentParsers.set('xmp', Xmp)


// ----- SCANNING -----


// This was one regular expression for a whole tag. A small file could make it run for minutes, because it started
// again at every '<' and read to the end each time. Now the text is read by hand and the work has a limit.
// Normal XMP needs its length times the depth of its tags, which is far below the limit.
const MIN_BUDGET = 20000000
let budget = Infinity

function spend(amount) {
	budget -= amount
	if (budget < 0) throw new Error('XMP is too complex')
}

// indexOf() that remembers the last result for each searched text. Repeated searches do not read the same part again.
function createFinder(string) {
	let cache = {}
	return (searched, from) => {
		let last = hasOwn(cache, searched) ? cache[searched] : undefined
		if (last !== undefined && from >= last.from && (last.index === -1 || from <= last.index)) return last.index
		let index = string.indexOf(searched, from)
		spend((index === -1 ? string.length : index) - from)
		cache[searched] = {from, index}
		return index
	}
}

// A-Z a-z 0-9 -
const isAttrNameChar = code => (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 45
const isNameChar     = code => isAttrNameChar(code) || code === 95
const isDigit        = code => code >= 48 && code <= 57
const isSpace        = code => code === 32 || (code >= 9 && code <= 13) || (code > 127 && /\s/.test(String.fromCharCode(code)))

const COLON = 58

// Reads <ns:name#id attr="value"> or <ns:name#id attr="value"/>. The id comes from idNestedTags().
function readTagHead(string, start, find) {
	let i = start + 1
	while (isNameChar(string.charCodeAt(i))) i++
	let nsEnd = i
	if (nsEnd === start + 1 || string.charCodeAt(i) !== COLON) return
	i++
	while (isNameChar(string.charCodeAt(i))) i++
	let nameEnd = i
	if (nameEnd === nsEnd + 1) return
	if (string[i] === '#' && isDigit(string.charCodeAt(i + 1))) {
		i += 2
		while (isDigit(string.charCodeAt(i))) i++
	}
	let attrsStart = i
	while (true) {
		let spaceStart = i
		while (isSpace(string.charCodeAt(i))) i++
		let char = string[i]
		let selfClosing = char === '/' && string[i + 1] === '>'
		if (selfClosing || char === '>') {
			spend(i - start)
			return {
				ns: string.slice(start + 1, nsEnd),
				name: string.slice(nsEnd + 1, nameEnd),
				id: string.slice(nameEnd, attrsStart),
				attrString: string.slice(attrsStart, i),
				end: i + (selfClosing ? 2 : 1),
				selfClosing
			}
		}
		let nameStart = i
		while (isNameChar(string.charCodeAt(i)) || string.charCodeAt(i) === COLON) i++
		let quote = string[i + 1]
		let valueEnd = -1
		if (nameStart > spaceStart && i > nameStart && string[i] === '=' && (quote === '"' || quote === "'"))
			valueEnd = find(quote, i + 2)
		if (valueEnd === -1) {
			spend(i - start)
			return
		}
		i = valueEnd + 1
	}
}


// ----- ATTRIBUTES -----


export class XmlAttr {

	// Finds everything that looks like ns:name="value".
	static findAll(string) {
		let attrs = []
		if (!string) return attrs
		let findQuote = createFinder(string)
		// Everything before start already belongs to an attribute.
		let start = 0
		let equals = -1
		while ((equals = string.indexOf('=', equals + 1)) !== -1) {
			let quote = string[equals + 1]
			if (quote !== '"' && quote !== "'") continue
			let nameStart = equals
			while (nameStart > start && isAttrNameChar(string.charCodeAt(nameStart - 1))) nameStart--
			if (nameStart === equals || nameStart === start || string[nameStart - 1] !== ':') continue
			let nsStart = nameStart - 1
			while (nsStart > start && isAttrNameChar(string.charCodeAt(nsStart - 1))) nsStart--
			if (nsStart === nameStart - 1) continue
			let end = findQuote(quote, equals + 2)
			if (end === -1) continue
			let value = normalizeValue(decodeEntities(string.slice(equals + 2, end)))
			attrs.push(new XmlAttr(string.slice(nsStart, nameStart - 1), string.slice(nameStart, equals), value))
			start = end + 1
			equals = end
		}
		return attrs
	}

	constructor(ns, name, value) {
		this.ns = ns
		this.name = name
		this.value = value
	}

	serialize() {
		return this.value
	}

}


// ----- TAGS -----


const VALUE_PROP = 'value'

export class XmlTag {

	// Handles both pair and self-closing tags. The end of a pair is the first closing tag with the same name and id.
	static findAll(xmpString, ns, name) {
		let tags = []
		if (!xmpString) return tags
		spend(xmpString.length)
		let find = createFinder(xmpString)
		let start = 0
		while ((start = xmpString.indexOf('<', start)) !== -1) {
			let head = readTagHead(xmpString, start, find)
			if (head === undefined
			|| (ns !== undefined && head.ns !== ns)
			|| (name !== undefined && head.name !== name)) {
				start++
				continue
			}
			let innerXml
			let end = head.end
			if (!head.selfClosing) {
				let closing = `</${head.ns}:${head.name}${head.id}>`
				let innerEnd = find(closing, end)
				if (innerEnd === -1) {
					start++
					continue
				}
				innerXml = xmpString.slice(end, innerEnd)
				end = innerEnd + closing.length
			}
			tags.push(new XmlTag(head.ns, head.name, head.attrString, innerXml))
			start = end
		}
		return tags
	}

	constructor(ns, name, attrString, innerXml) {
		this.ns = ns
		this.name = name
		this.attrString = attrString
		this.innerXml = innerXml
		this.attrs = XmlAttr.findAll(attrString)
		this.children = XmlTag.findAll(innerXml)
		this.value = this.children.length === 0 ? normalizeValue(decodeEntities(innerXml)) : undefined
		this.properties = [...this.attrs, ...this.children]
	}

	get isPrimitive() {
		return this.value !== undefined
			&& this.attrs.length === 0
			&& this.children.length === 0
	}

	get isListContainer() {
		return this.children.length === 1
			&& this.children[0].isList
	}

	get isList() {
		let {ns, name} = this
		return ns === 'rdf'
			&& (name === 'Seq' || name === 'Bag' || name === 'Alt')
	}

	get isListItem() {
		return this.ns === 'rdf' && this.name === 'li'
	}

	serialize() {
		// invalid and undefined
		if (this.properties.length === 0 && this.value === undefined)
			return undefined
		// primitive property
		if (this.isPrimitive)
			return this.value
		// tag containing list tag <ns:tag><rdf:Seq>...</rdf:Seq></ns:tag>
		if (this.isListContainer)
			return this.children[0].serialize()
		// list tag itself <rdf:Seq>...</rdf:Seq>
		if (this.isList)
			return unwrapArray(this.children.map(serialize))
		// sometimes <rdf:li> may have a single object-tag child. We need that object returned.
		if (this.isListItem && this.children.length === 1 && this.attrs.length === 0)
			return this.children[0].serialize()
		// process attributes and children tags into object
		let output = {}
		for (let prop of this.properties)
			assignToObject(prop, output)
		if (this.value !== undefined)
			output[VALUE_PROP] = this.value
		return undefinedIfEmpty(output)
	}

}


// ----- UTILS -----


function assignToObject(prop, target) {
	let serialized = prop.serialize()
	if (serialized !== undefined && isSafeKey(prop.name))
		target[prop.name] = serialized
}

var serialize = prop => prop.serialize()

var unwrapArray = array => array.length === 1 ? array[0] : array

// Names come from the file. Without the check for own properties, a namespace that is called 'constructor'
// would write into Object itself.
var getNamespace = (ns, root) => hasOwn(root, ns) ? root[ns] : root[ns] = {}
var isSafeKey = key => key !== '__proto__'

const CDATA_START = '<![CDATA['
const CDATA_END = ']]>'
const entities = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"}
function decodeEntities(string) {
	if (typeof string !== 'string') return string
	let output = ''
	let position = 0
	let start
	while ((start = string.indexOf(CDATA_START, position)) !== -1) {
		let end = string.indexOf(CDATA_END, start + CDATA_START.length)
		if (end === -1) break
		output += decodeReferences(string.slice(position, start)) + string.slice(start + CDATA_START.length, end)
		position = end + CDATA_END.length
	}
	return output + decodeReferences(string.slice(position))
}

function decodeReferences(string) {
	if (!string.includes('&')) return string
	return string.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|(amp|lt|gt|quot|apos));/g, (match, decimal, hex, name) => {
		if (name) return entities[name]
		let code = decimal ? parseInt(decimal, 10) : parseInt(hex, 16)
		if (code === 0 || code > 0x10FFFF) return match
		if (code < 0x10000) return String.fromCharCode(code)
		code -= 0x10000
		return String.fromCharCode(0xD800 + (code >> 10), 0xDC00 + (code & 0x3FF))
	})
}

const MAX_SAFE_INTEGER = 9007199254740991

export function normalizeValue(value) {
	if (isUndefinable(value)) return undefined
	let num = Number(value)
	// Long IDs would lose their last digits as a number.
	if (!Number.isNaN(num)) return /^\s*[+-]?\d+\s*$/.test(value) && Math.abs(num) > MAX_SAFE_INTEGER ? value.trim() : num
	let lowercase = value.toLowerCase()
	if (lowercase === 'true') return true
	if (lowercase === 'false') return false
	return value.trim()
}

function isUndefinable(value) {
	return value === null
		|| value === undefined
		|| value === 'null'
		|| value === 'undefined'
		|| value === ''
		|| value.trim() === ''
}

const identifiableTags = [
	// Basic lists and items
	'rdf:li', 'rdf:Seq', 'rdf:Bag', 'rdf:Alt',
	// This is special case when list items can immediately contain nested rdf:Description
	// e.g. <rdf:Bag><rdf:li><rdf:Description mwg-rs:Name="additional data"><... actual inner tag ...></rdf:Description></rdf:li></rdf:Bag>
	'rdf:Description'
]
const nestedLiRegex = new RegExp(`(<|\\/)(${identifiableTags.join('|')})`, 'g')
export function idNestedTags(xmpString) {
	let stacks = {}
	let counts = {}
	for (let tag of identifiableTags) {
		stacks[tag] = []
		counts[tag] = 0
	}
	return xmpString.replace(nestedLiRegex, (match, prevChar, tag) => {
		if (prevChar === '<') {
			let id = ++counts[tag]
			stacks[tag].push(id)
			return `${match}#${id}`
		} else {
			let id = stacks[tag].pop()
			return `${match}#${id}`
		}
	})
}