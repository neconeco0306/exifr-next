import {FileParserBase} from '../parser.mjs'
import {fileParsers, segmentParsers} from '../plugins.mjs'
import * as platform from '../util/platform.mjs'
import dynamicImport from '../util/import.mjs'
import {uint8ArrayToText} from '../util/BufferView.mjs'


let zlibPromise = dynamicImport('zlib')

// https://dev.exiv2.org/projects/exiv2/wiki/The_Metadata_in_PNG_files
// http://www.libpng.org/pub/png/spec/1.2/PNG-Chunks.html

const PNG_MAGIC_BYTES = '\x89\x50\x4e\x47\x0d\x0a\x1a\x0a'

const PNG_XMP_PREFIX = 'XML:com.adobe.xmp'

const LENGTH_SIZE = 4
const TYPE_SIZE = 4
const CRC_SIZE = 4

const IHDR = 'ihdr'
const ICCP = 'iccp'
const TEXT = 'text'
const ITXT = 'itxt'
const ZTXT = 'ztxt'
const IEND = 'iend'
const IDAT = 'idat'
const EXIF = 'exif' // eXIf
const pngMetaChunks = [IHDR, ICCP, TEXT, ITXT, ZTXT, EXIF]

// Small compressed chunks can become very large.
const MAX_INFLATED_SIZE = 64 * 1024 * 1024

export class PngFileParser extends FileParserBase {

	static type = 'png'

	static canHandle(file, firstTwoBytes) {
		return firstTwoBytes === 0x8950
			&& file.getUint32(0) === 0x89504e47
			&& file.getUint32(4) === 0x0d0a1a0a
	}

	async parse() {
		await this.findPngChunks(PNG_MAGIC_BYTES.length)
		await this.readSegments(this.metaChunks)
		this.findIhdr()
		await this.attempt('parseTextChunks')
		await this.attempt('findExif')
		await this.attempt('findXmp')
		await this.attempt('findIcc')
	}

	// Never thrown, also without silentErrors.
	catchError(err) {
		this.errors.push(err)
	}

	// All compressed parts of the file together.
	inflatedSize = 0

	async inflate(uint8array) {
		let zlib = await zlibPromise
		let output = zlib.inflateSync(uint8array, {maxOutputLength: Math.max(1, MAX_INFLATED_SIZE - this.inflatedSize)})
		this.inflatedSize += output.length
		return output
	}

	metaChunks = []
	unknownChunks = []

	// Metadata can also be after the image data. So we go from chunk to chunk until the end,
	// but only read the headers.
	async findPngChunks(offset) {
		let {file} = this
		// No await in the condition of the loop, because the bundles for old browsers cannot do that.
		let readable = await this.ensureBytes(offset, LENGTH_SIZE + TYPE_SIZE)
		while (readable) {
			let size = file.getUint32(offset) // size without crc
			let marker = file.getUint32(offset + LENGTH_SIZE)
			let name = file.getString(offset + LENGTH_SIZE, 4)
			let type = name.toLowerCase()
			let start = offset + LENGTH_SIZE + TYPE_SIZE
			let length = size + LENGTH_SIZE + TYPE_SIZE + CRC_SIZE
			let seg = {type, offset, length, start, size, marker}
			// Every part of a file from a server is a request. There, only what is before the image is read.
			if (type === IEND || (type === IDAT && file.chunked && file.size === undefined)) {
				readable = false
			} else {
				if (!pngMetaChunks.includes(type)) {
					this.unknownChunks.push(seg)
				} else if (size > 0) {
					let complete = await this.ensureBytes(start, size)
					if (complete) this.metaChunks.push(seg)
				}
				offset += length
				readable = await this.ensureBytes(offset, LENGTH_SIZE + TYPE_SIZE)
			}
		}
	}

	// PNG additionally stores simple string key:value pairs each in separate tEXt, zTXt and iTXt chunks.
	// There can be many of them, the format is simple enough to not mandate custom segment-parser class.
	// For simplicity's and performance's sake. And these chunks do not specifically belong (like for example into iptc, exif, etc...)
	// So we're just parse it all here and merge the output into ihdr (rest of PNG header data).
	async parseTextChunks() {
		for (let i = 0; i < this.metaChunks.length; i++) {
			let {type} = this.metaChunks[i]
			if (type !== TEXT && type !== ZTXT && type !== ITXT) continue
			let text = await this.attempt('readTextChunk', this.metaChunks[i])
			if (text === undefined) continue
			if (text.key === PNG_XMP_PREFIX)
				this.xmp = text.value
			else
				this.injectKeyValToIhdr(text.key, text.value)
		}
	}

	// http://www.libpng.org/pub/png/spec/1.2/PNG-Chunks.html#C.tEXt
	// tEXt: key, null, text
	// zTXt: key, null, 1 byte method, compressed text
	// iTXt: key, null, 1 byte is compressed, 1 byte method, language, null, translated key, null, UTF-8 text
	async readTextChunk({type, chunk}) {
		let bytes = chunk.toUint8()
		let keyEnd = findNull(bytes, 0)
		let key = uint8ArrayToText(bytes.subarray(0, keyEnd))
		let start = keyEnd + 1
		let compressed = type === ZTXT
		if (type === ZTXT)
			start += 1
		else if (type === ITXT) {
			compressed = bytes[start] === 1
			start = findNull(bytes, findNull(bytes, start + 2) + 1) + 1
		}
		let content = bytes.subarray(start)
		if (compressed) {
			// Browsers have no zlib that works at once.
			if (!platform.node) return undefined
			content = await this.inflate(content)
		}
		return {key, value: uint8ArrayToText(content.subarray(0, findNull(content, 0)))}
	}

	injectKeyValToIhdr(key, val) {
		let parser = this.parsers.ihdr
		if (parser) parser.raw.set(key, val)
	}

	findIhdr() {
		let seg = this.metaChunks.find(seg => seg.type === IHDR)
		if (!seg) return
		// ihdr option is undefined by default (because we don't want jpegs and heic files to pick it up)
		// so here we create it for every png file. But only if user didn't explicitly disabled it.
		if (this.options[IHDR].enabled !== false)
			this.createParser(IHDR, seg.chunk)
	}

	async findExif() {
		let seg = this.metaChunks.find(info => info.type === 'exif')
		if (!seg) return
		this.injectSegment('tiff', seg.chunk)
	}

	async findXmp() {
		if (this.xmp !== undefined) this.injectSegment('xmp', this.xmp)
	}

	async findIcc() {
		let seg = this.metaChunks.find(info => info.type === ICCP)
		if (!seg) return
		let {chunk} = seg
		let chunkHead = chunk.getUint8Array(0, Math.min(81, chunk.byteLength))
		// icc profile has variable length (up to 80B) followed by null terminator.
		let nameLength = 0
		// Get length of the profile name by looking for the null terminator.
		while (nameLength < 80 && chunkHead[nameLength] !== 0) nameLength++
		// Recalculate actual ICC data position.
		let iccpHeaderLength = nameLength + 2 // 1 byte null terminator, + 1 byte compression
		let profileName = chunk.getString(0, nameLength)
		this.injectKeyValToIhdr('ProfileName', profileName)
		// ICC data is zlib compressed by default. Spec doesn't even allow raw data.
		if (platform.node) {
			this.injectSegment('icc', await this.inflate(chunk.toUint8().subarray(iccpHeaderLength)))
		}
	}

}

function findNull(bytes, offset) {
	while (offset < bytes.length && bytes[offset] !== 0) offset++
	return offset
}

fileParsers.set('png', PngFileParser)