// Tests for the changes in exifr-next. All files are made here, so no pictures are needed.
// They also test the files in dist/, which is what people install:  EXIFR=dist/full.legacy.umd.js npx mocha test/next.spec.mjs
import {promises as fs} from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import {assert} from './test-util-core.mjs'
import {createRequire} from 'module'
import * as source from '../src/bundles/full.mjs'

const bundle = process.env.EXIFR
const exifr = bundle ? createRequire(import.meta.url)('../' + bundle) : source
// The bundle for old browsers has no zlib and cannot read files from the disk.
const legacy = bundle !== undefined && bundle.includes('legacy')
const itModern = legacy ? it.skip : it

const {parse} = exifr
const utf8 = string => Buffer.from(string, 'utf8')
const latin1 = string => Buffer.from(string, 'latin1')
const u16 = n => { let b = Buffer.alloc(2); b.writeUInt16BE(n); return b }
const u32 = n => { let b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const u32le = n => { let b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const cat = (...parts) => Buffer.concat(parts.map(part => typeof part === 'string' ? latin1(part) : part))

const BYTE = 1, ASCII = 2, LONG = 4, RATIONAL = 5
const ascii = (tag, value) => [tag, ASCII, cat(value, '\0')]
const long  = (tag, value) => [tag, LONG, u32(value), 1]
const rational = (tag, ...pairs) => [tag, RATIONAL, cat(...pairs.map(([a, b]) => cat(u32(a), u32(b)))), pairs.length]

// Makes TIFF data (big endian). `gap` puts the values and the GPS block far away from the list of tags.
function tiff({ifd0 = [], exif = [], gps = [], ifd1 = []}, gap = 0) {
	let blocks = [ifd0.slice(), exif, gps, ifd1]
	const size = tags => 2 + tags.length * 12 + 4
	if (exif.length) blocks[0].push([0x8769, LONG, null, 1])
	if (gps.length)  blocks[0].push([0x8825, LONG, null, 1])
	let ifd0Offset = 8
	let exifOffset = ifd0Offset + size(blocks[0]) + gap
	let gpsOffset  = exifOffset + size(exif) + gap
	let ifd1Offset = gpsOffset + size(gps)
	let dataOffset = ifd1Offset + size(ifd1) + gap
	let data = Buffer.alloc(0)
	let out = Buffer.alloc(dataOffset)
	cat('MM', u16(42), u32(8)).copy(out)
	let offsets = [ifd0Offset, exifOffset, gpsOffset, ifd1Offset]
	blocks.forEach((tags, b) => {
		let pos = offsets[b]
		pos += u16(tags.length).copy(out, pos)
		for (let [tag, type, value, count] of tags) {
			if (value === null) value = u32(tag === 0x8769 ? exifOffset : gpsOffset)
			let field = value
			if (value.length > 4) {
				field = u32(dataOffset + data.length)
				data = cat(data, value, value.length % 2 ? '\0' : '')
			}
			cat(u16(tag), u16(type), u32(count === undefined ? value.length : count), field).copy(out, pos)
			pos += 12
		}
		if (b === 0 && ifd1.length) u32(ifd1Offset).copy(out, pos)
	})
	return cat(out, data)
}

const segment = (marker, content) => cat(Buffer.from([0xff, marker]), u16(content.length + 2), content)
const exifSegment = tags => segment(0xe1, cat('Exif\0\0', Buffer.isBuffer(tags) ? tags : tiff(tags)))
const XMP = 'http://ns.adobe.com/xap/1.0/\0'
const xmpSegment = xmp => segment(0xe1, cat(XMP, utf8(xmp)))
const end = cat(Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]), Buffer.alloc(200, 7), Buffer.from([0xff, 0xd9]))
const jpeg = (...segments) => cat(Buffer.from([0xff, 0xd8]), ...segments, end)
const rdf = (attrs, inner = '') => `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description ${attrs}>${inner}</rdf:Description></rdf:RDF></x:xmpmeta>`

const north = ascii(1, 'N'), south = ascii(1, 'S'), east = ascii(3, 'E'), west = ascii(3, 'W')
const lat = rational(2, [33, 1], [30, 1], [0, 1]), lon = rational(4, [130, 1], [15, 1], [0, 1])

const box = (kind, ...content) => { let c = cat(...content); return cat(u32(c.length + 8), kind, c) }
const fullBox = (kind, version, ...content) => box(kind, u32(version << 24), ...content)

describe('exifr-next', () => {

	let folder, count = 0
	before(async () => folder = await fs.mkdtemp(path.join(os.tmpdir(), 'exifr-next-')))
	after(async () => {
		for (let name of await fs.readdir(folder)) await fs.unlink(path.join(folder, name))
		await fs.rmdir(folder)
	})
	async function file(data) {
		if (legacy) return new Blob([data])
		let filePath = path.join(folder, `${count++}.bin`)
		await fs.writeFile(filePath, data)
		return filePath
	}
	// The same result from memory and from the disk, where the file is read in parts.
	async function parseBoth(data, options) {
		let a = await parse(data, options)
		let b = await parse(await file(data), options)
		assert.deepEqual(b, a)
		return a
	}

	describe('text', () => {

		it('XPTitle in Japanese and with an emoji', async () => {
			for (let title of ['最高の写真', '一月の旅', '東京　タワー', 'A最一', '一', '東京の写真', 'Tokyo 東京 😀', 'plain']) {
				let data = jpeg(exifSegment({ifd0: [[0x9c9b, BYTE, Buffer.from(title + '\0', 'utf16le')]]}))
				assert.equal((await parseBoth(data)).XPTitle, title)
			}
		})

		it('XPTitle in big endian', async () => {
			let data = jpeg(exifSegment({ifd0: [[0x9c9b, BYTE, Buffer.from('plain\0', 'utf16le').swap16()]]}))
			assert.equal((await parseBoth(data)).XPTitle, 'plain')
		})

		it('Latin-1 and UTF-8 in EXIF', async () => {
			let get = async bytes => (await parseBoth(jpeg(exifSegment({ifd0: [[0x8298, ASCII, cat(bytes, '\0')]]})))).Copyright
			assert.equal(await get(latin1('© 2020 Zoë')), '© 2020 Zoë')
			assert.equal(await get(utf8('© 2020 山田')), '© 2020 山田')
			assert.equal(await get(utf8('山田').slice(0, 5)), '山\uFFFD')
		})

		it('IPTC in UTF-8 and in Latin-1', async () => {
			for (let encode of [utf8, latin1]) {
				let text = encode('Teknikens värld')
				let data = cat('Photoshop 3.0\0', '8BIM', u16(0x0404), u16(0), u32(text.length + 5), Buffer.from([0x1c, 2, 80]), u16(text.length), text)
				let output = await parseBoth(jpeg(segment(0xed, data)), {iptc: true})
				assert.equal(output.Byline, 'Teknikens värld')
			}
		})

		it('entities in XMP', async () => {
			let output = await parseBoth(jpeg(xmpSegment(rdf('dc:a="Tom &amp; Jerry" dc:b="&#x6771;&#20140; &#x1F600; &lt;3"', '<dc:c>&amp;lt;</dc:c>'))), {xmp: true})
			assert.deepEqual(output, {a: 'Tom & Jerry', b: '東京 😀 <3', c: '&lt;'})
		})

		it('long numbers in XMP', async () => {
			let output = await parseBoth(jpeg(xmpSegment(rdf('a:id="1234567890123456789" a:n="42" a:f="1.50"'))), {xmp: true})
			assert.deepEqual(output, {id: '1234567890123456789', n: 42, f: 1.5})
		})

		it('extended XMP that is cut in the middle of a character, in the wrong order', async () => {
			let main = '<rdf:Description xmlns:a="a" a:x="1"/>'
			let big = utf8(`<rdf:Description xmlns:b="b"><b:text>${'東京'.repeat(12000)}</b:text></rdf:Description>`)
			let parts = []
			for (let offset = 0; offset < big.length; offset += 40000)
				parts.push(segment(0xe1, cat('http://ns.adobe.com/xmp/extension/\0', '0'.repeat(32), u32(big.length), u32(offset), big.slice(offset, offset + 40000))))
			for (let segments of [parts, parts.slice().reverse()]) {
				let output = await parseBoth(jpeg(xmpSegment(main), ...segments), {xmp: {multiSegment: true}})
				assert.equal(output.text, '東京'.repeat(12000))
			}
		})

	})

	describe('lost metadata', () => {

		it('EXIF that is not in the first 512 bytes', async () => {
			for (let size of [600, 5000, 65533]) {
				let output = await parse(await file(jpeg(segment(0xe5, Buffer.alloc(size)), exifSegment({ifd0: [ascii(0x010f, 'Maker')]}))))
				assert.equal(output.Make, 'Maker')
			}
		})

		it('segments at every position around the border of the chunks', async () => {
			let exif = exifSegment({ifd0: [ascii(0x010f, 'Maker')]})
			let xmp = xmpSegment(rdf('dc:a="b"'))
			for (let border of [512, 512 + 65536])
				for (let start = border - 90; start < border + 10; start += 3) {
					let fill = start - 2 - exif.length
					let fillers = []
					while (fill > 60000) { fillers.push(segment(0xe5, Buffer.alloc(30000))); fill -= 30004 }
					fillers.push(segment(0xe5, Buffer.alloc(fill - 4)))
					let output = await parse(await file(jpeg(exif, ...fillers, xmp)), {xmp: true})
					assert.deepEqual(output, {Make: 'Maker', a: 'b'}, `start ${start}`)
				}
		})

		it('IPTC in a segment that is larger than a chunk', async () => {
			let text = latin1('Name')
			let iptc = cat('8BIM', u16(0x0404), u16(0), u32(text.length + 5), Buffer.from([0x1c, 2, 80]), u16(text.length), text)
			let icon = size => cat('8BIM', u16(0x040c), u16(0), u32(size), Buffer.alloc(size, 1))
			for (let [before, after] of [[10, 65000], [40000, 10], [65400, 10]]) {
				let data = jpeg(exifSegment({ifd0: [ascii(0x010f, 'Maker')]}), segment(0xe5, Buffer.alloc(300)), segment(0xed, cat('Photoshop 3.0\0', icon(before), iptc, icon(after))), xmpSegment(rdf('dc:a="b"')))
				for (let options of [{iptc: true, xmp: true}, {iptc: true, xmp: true, chunkSize: 4096}]) {
					let output = await parse(await file(data), options)
					assert.equal(output.Byline, 'Name', `${before} ${after} ${options.chunkSize}`)
					// With small chunks, the limit of chunks is reached before the XMP.
					if (!options.chunkSize) assert.equal(output.a, 'b')
				}
			}
		})

		it('text that is a little longer than the segment', async () => {
			let data = tiff({ifd0: [ascii(0x010f, 'x'), ascii(0x010e, 'A long description')]})
			let output = await parseBoth(jpeg(exifSegment(data.slice(0, -4))))
			assert.equal(output.ImageDescription, 'A long descripti')
		})

		it('one damaged tag does not hide the others', async () => {
			let data = tiff({ifd0: [ascii(0x010f, 'Maker'), ascii(0x0110, 'A long model name'), ascii(0x0131, 'Program')], gps: [north, lat, east, lon]})
			data.writeUInt32BE(0x7fffffff, 8 + 2 + 12 + 8)
			let output = await parseBoth(jpeg(exifSegment(data)))
			assert.equal(output.Make, 'Maker')
			assert.equal(output.Software, 'Program')
			assert.equal(output.latitude, 33.5)
			assert.isUndefined(output.Model)
			assert.lengthOf(output.errors, 1)
		})

		it('the offset of the EXIF block has the wrong type', async () => {
			let data = tiff({ifd0: [ascii(0x010f, 'Maker')], exif: [ascii(0x9003, '2020:01:02 03:04:05')]})
			data.writeUInt16BE(2, 8 + 2 + 12 + 2)
			data.writeUInt32BE(154, 8 + 2 + 12 + 4)
			let output = await parseBoth(jpeg(exifSegment(data)))
			assert.equal(output.Make, 'Maker')
			assert.equal(+output.DateTimeOriginal, +new Date(2020, 0, 2, 3, 4, 5))
		})

		it('.tif with values and GPS far away', async () => {
			let data = tiff({ifd0: [ascii(0x010f, 'Long maker name')], exif: [ascii(0x9003, '2020:01:02 03:04:05')], gps: [south, lat, west, lon]}, 200000)
			let output = await parseBoth(data)
			assert.equal(output.Make, 'Long maker name')
			assert.equal(output.latitude, -33.5)
			assert.equal(output.longitude, -130.25)
			assert.equal(+output.DateTimeOriginal, +new Date(2020, 0, 2, 3, 4, 5))
			assert.isUndefined(output.errors)
		})

		it('.tif thumbnail far away', async () => {
			let data = tiff({ifd0: [ascii(0x010f, 'x')], ifd1: [long(0x0201, 300000), long(0x0202, 5)]}, 1000)
			data = cat(data, Buffer.alloc(300000 - data.length), 'THUMB', Buffer.alloc(100))
			for (let input of [data, await file(data)])
				assert.equal((await exifr.thumbnail(input)).toString(), 'THUMB')
		})

	})

	describe('GPS', () => {

		const place = gps => exifr.gps(jpeg(exifSegment({gps})))

		it('degrees only, and degrees and minutes', async () => {
			assert.deepEqual(await place([south, rational(2, [67, 2]), west, rational(4, [130, 1], [15, 1])]), {latitude: -33.5, longitude: -130.25})
		})

		it('0/0 is no place', async () => {
			let none = [[0, 0], [0, 0], [0, 0]]
			assert.isUndefined(await place([north, rational(2, ...none), east, rational(4, ...none)]))
		})

		it('pick reads the hemisphere too', async () => {
			let output = await parseBoth(jpeg(exifSegment({gps: [south, lat, west, lon]})), ['GPSLatitude', 'GPSLongitude'])
			assert.equal(output.latitude, -33.5)
			assert.equal(output.longitude, -130.25)
			assert.isUndefined(output.GPSLatitudeRef)
		})

	})

	it('an unknown date is not the year 1899', async () => {
		let output = await parseBoth(jpeg(exifSegment({ifd0: [ascii(0x0132, '0000:00:00 00:00:00')]})))
		assert.equal(output.ModifyDate, '0000:00:00 00:00:00')
	})

	describe('PNG', () => {

		const chunk = (type, content) => cat(u32(content.length), type, content, u32(0))
		const png = (...chunks) => cat('\x89PNG\r\n\x1a\n', chunk('IHDR', cat(u32(1), u32(1), Buffer.from([8, 2, 0, 0, 0]))), ...chunks, chunk('IEND', cat()))
		const image = [1, 2, 3, 4, 5].map(() => chunk('IDAT', Buffer.alloc(40000, 1)))

		it('EXIF, XMP and text after the image', async () => {
			let data = png(...image, chunk('eXIf', tiff({ifd0: [ascii(0x010f, 'Maker')]})), chunk('iTXt', cat('XML:com.adobe.xmp\0\0\0\0\0', utf8(rdf('dc:a="東京"')))), chunk('tEXt', cat('Title\0', latin1('Zoë'))))
			let output = await parseBoth(data, {xmp: true})
			assert.equal(output.Make, 'Maker')
			assert.equal(output.a, '東京')
			assert.equal(output.Title, 'Zoë')
			assert.isUndefined(output.errors)
		})

		it('no EXIF, no text, and a large image as base64', async () => {
			let chunks = Array.from({length: 600}, () => chunk('IDAT', Buffer.alloc(8192, 1)))
			let data = png(...chunks, chunk('tEXt', cat('Title\0a\0')))
			let start = Date.now()
			let output = await parse('data:image/png;base64,' + data.toString('base64'))
			assert.equal(output.Title, 'a')
			assert.equal((await parseBoth(data)).Title, 'a')
			assert.isUndefined(output.errors)
			assert.isBelow(Date.now() - start, 1500)
		})

		it('thousands of empty chunks', async () => {
			let empty = chunk('abCd', Buffer.alloc(0)), text = chunk('tEXt', cat('k\0v'))
			let start = Date.now()
			await parse(await file(png(Buffer.concat(Array.from({length: 80000}, (_, i) => i % 2 ? empty : text)))))
			assert.isBelow(Date.now() - start, 3000)
		})

		itModern('many small chunks that become very large together', async () => {
			let big = zlib.deflateSync(Buffer.alloc(20 * 1024 * 1024, 'a'))
			let output = await parse(png(...[1, 2, 3, 4, 5, 6].map(i => chunk('zTXt', cat(`k${i}\0\0`, big)))))
			assert.lengthOf(Object.keys(output).filter(key => /^k\d/.test(key)), 3)
			assert.lengthOf(output.errors, 3)
		})

		itModern('iTXt, compressed iTXt and zTXt', async () => {
			let data = png(chunk('iTXt', cat('parameters\0\0\0ja\0', utf8('題\0東京の猫'))), chunk('iTXt', cat('b\0\x01\0\0\0', zlib.deflateSync(utf8('圧縮')))), chunk('zTXt', cat('c\0\0', zlib.deflateSync(utf8('text')))), ...image)
			let output = await parseBoth(data)
			assert.equal(output.parameters, '東京の猫')
			assert.equal(output.b, '圧縮')
			assert.equal(output.c, 'text')
		})

		itModern('a small chunk that becomes very large', async () => {
			let output = await parse(png(chunk('zTXt', cat('c\0\0', zlib.deflateSync(Buffer.alloc(80 * 1024 * 1024)))), chunk('tEXt', cat('Title\0a'))))
			assert.equal(output.Title, 'a')
			assert.isUndefined(output.c)
			assert.lengthOf(output.errors, 1)
		})

		itModern('a file from a server', async () => {
			let data = png(chunk('tEXt', cat('Title\0a')), ...image)
			for (let ranges of [true, false]) {
				let server = http.createServer((req, res) => {
					let match = ranges && /bytes=(\d+)-(\d+)/.exec(req.headers.range || '')
					if (match && Number(match[1]) >= data.length) res.writeHead(416)
					else if (match) res.writeHead(206)
					res.end(match ? data.slice(Number(match[1]), Number(match[2]) + 1) : data)
				})
				await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
				try {
					let output = await parse(`http://127.0.0.1:${server.address().port}/a.png`)
					assert.equal(output.Title, 'a')
					assert.isUndefined(output.errors)
				} finally {
					server.close()
				}
			}
		})

	})

	describe('WebP', () => {

		const chunk = (type, content) => cat(type, u32le(content.length), content, content.length % 2 ? '\0' : '')
		const webp = (...chunks) => { let c = cat('WEBP', ...chunks); return cat('RIFF', u32le(c.length), c) }

		it('EXIF and XMP after the image', async () => {
			for (let prefix of ['', 'Exif\0\0']) {
				let data = webp(chunk('VP8X', Buffer.alloc(10)), chunk('VP8 ', Buffer.alloc(150001)), chunk('EXIF', cat(prefix, tiff({ifd0: [ascii(0x010f, 'Maker')], gps: [north, lat, west, lon]}))), chunk('XMP ', utf8(rdf('dc:a="東京"'))))
				let output = await parseBoth(data, {xmp: true})
				assert.equal(output.Make, 'Maker')
				assert.equal(output.longitude, -130.25)
				assert.equal(output.a, '東京')
			}
		})

	})

	describe('HEIC and AVIF', () => {

		// method 0: offset in the file, 1: offset in the idat box
		function heif({brands = ['mif1', 'heic'], major = 'heic', method = 0, colr = true, base = 0}) {
			let exif = cat(u32(6), 'Exif\0\0', tiff({ifd0: [ascii(0x010f, 'Maker')]}))
			let xmp = utf8(rdf('dc:a="東京"'))
			let infe = (id, type, rest) => fullBox('infe', 2, u16(id), u16(0), type, rest)
			let ftyp = box('ftyp', major, u32(0), ...brands)
			let relative = (start, add = 0) => u32(Math.max(0, start - base) + add)
			let make = start => box('meta', u32(0),
				fullBox('hdlr', 0, u32(0), 'pict', Buffer.alloc(13)),
				fullBox('iinf', 0, u16(3), infe(1, 'hvc1', '\0'), infe(2, 'Exif', '\0'), infe(3, 'mime', '\0application/rdf+xml\0')),
				box('iprp', box('ipco', colr ? box('colr', 'nclx', Buffer.alloc(7)) : '')),
				fullBox('iloc', 1, Buffer.from([0x44, 0x40]), u16(2),
					u16(2), u16(method), u16(0), u32(base), u16(1), relative(start), u32(exif.length),
					u16(3), u16(method), u16(0), u32(base), u16(1), relative(start, exif.length), u32(xmp.length)),
				method === 1 ? box('idat', exif, xmp) : '')
			if (method === 1) return cat(ftyp, make(0), box('mdat', Buffer.alloc(100)))
			let start = ftyp.length + make(0).length + 8 + 90000
			return cat(ftyp, make(start), box('mdat', Buffer.alloc(90000), exif, xmp))
		}

		it('many brands (iOS 18)', async () => {
			let data = heif({brands: ['mif1', 'miaf', 'MiHB', 'MiHE', 'MiPr', 'tmap', 'heic', 'hevc', 'unif', 'heix']})
			assert.equal((await parseBoth(data)).Make, 'Maker')
		})

		it('only the main brand says what it is', async () => {
			for (let major of ['heix', 'avif'])
				assert.equal((await parseBoth(heif({major, brands: ['mif1']}))).Make, 'Maker')
		})

		it('base offset, and data in the idat box', async () => {
			assert.equal((await parseBoth(heif({base: 5000}))).Make, 'Maker')
			assert.equal((await parseBoth(heif({method: 1}))).Make, 'Maker')
		})

		it('XMP, and a color box without an ICC profile', async () => {
			let output = await parseBoth(heif({}), {xmp: true, icc: true})
			assert.deepEqual(output, {Make: 'Maker', a: '東京'})
		})

		it('options for parts that the file does not have', async () => {
			for (let options of [true, {xmp: true}, {icc: true}, {xmp: true, icc: true, iptc: true}]) {
				let data = heif({}).toString('latin1').replace('mime\0application', 'none\0application')
				assert.equal((await parseBoth(latin1(data), options)).Make || (await parseBoth(latin1(data), options)).ifd0.Make, 'Maker')
				let noExif = heif({}).toString('latin1').replace('Exif\0', 'none\0')
				let output = await parseBoth(latin1(noExif), options) || {}
				assert.isUndefined(output.errors)
			}
		})

		it('a box without a length ends with an error', async () => {
			let data = cat(box('ftyp', 'heic', u32(0), 'mif1', 'heic'), u32(0), 'free', Buffer.alloc(100))
			assert.lengthOf((await parseBoth(data)).errors, 1)
		})

	})

	it('dates of EXIF stay Date objects if XMP has them too', async () => {
		let chunk = (type, content) => cat(type, u32le(content.length), content, content.length % 2 ? '\0' : '')
		let c = cat('WEBP', chunk('EXIF', tiff({exif: [ascii(0x9004, '2020:01:02 03:04:05')]})), chunk('XMP ', utf8(rdf('xmp:CreateDate="2020-01-02T03:04:05" xmp:Rating="5"'))))
		let output = await parseBoth(cat('RIFF', u32le(c.length), c), {xmp: true})
		assert.instanceOf(output.CreateDate, Date)
		assert.equal(output.Rating, 5)
	})

	describe('files that want to do harm', () => {

		it('an ICC text with 4 billion entries', async () => {
			let icc = Buffer.alloc(200)
			icc.writeUInt32BE(1, 128)
			cat('desc', u32(144), u32(40)).copy(icc, 132)
			cat('mluc', u32(0), u32(0xffffffff), u32(0), 'enUS', u32(4), u32(28), '\0H\0i').copy(icc, 144)
			let output = await parseBoth(jpeg(segment(0xe2, cat('ICC_PROFILE\0\x01\x01', icc))), {icc: true})
			assert.exists(output)
		})

		it('thousands of tags with the same large value', async () => {
			let tags = Array.from({length: 3000}, (_, i) => [0xd000 + i, ASCII, null, 1000000])
			let data = cat(tiff({ifd0: [ascii(0x010f, 'Maker'), ...tags.map(([tag]) => long(tag, 0))]}), Buffer.alloc(1100000, 'a'))
			for (let i = 0; i < 3000; i++) {
				let offset = 8 + 2 + 12 + i * 12
				data.writeUInt16BE(ASCII, offset + 2)
				data.writeUInt32BE(1000000, offset + 4)
				data.writeUInt32BE(40000, offset + 8)
			}
			let output = await parse(data)
			assert.equal(output.Make, 'Maker')
			assert.isBelow(Object.keys(output).length, 10)
		})

		it('XMP cannot change Object', async () => {
			let {keys} = Object
			let xmp = rdf('constructor:keys="1" __proto__:polluted="1"', '<constructor:assign>1</constructor:assign><__proto__:polluted2>1</__proto__:polluted2><a:b><c:__proto__><d:polluted3>1</d:polluted3></c:__proto__></a:b>')
			for (let mergeOutput of [true, false])
				await parse(jpeg(xmpSegment(xmp)), {xmp: true, mergeOutput})
			assert.equal(Object.keys, keys)
			assert.isUndefined({}.polluted)
			assert.isUndefined({}.polluted2)
			assert.isUndefined({}.polluted3)
		})

		it('XMP that is made to be slow', async () => {
			let size = 60000
			let fill = text => text.repeat(Math.ceil(size / text.length)).slice(0, size)
			let unique = ''
			for (let i = 0; unique.length < size; i++) unique += `<a:b${i}>`
			let xmps = [
				rdf(fill('a') + '="1"'),
				rdf(fill(' ')),
				rdf('', fill('<a:b>')),
				rdf('', fill('<a:b c="')),
				rdf('', fill('<a:b c=\'<a:b c="\' ')),
				rdf('', fill('<rdf:Description>')),
				rdf('', '<a:b>' + fill('<![CDATA[') + '</a:b>'),
				rdf('', unique),
			]
			for (let xmp of xmps) {
				let start = Date.now()
				let output = await parse(jpeg(exifSegment({ifd0: [ascii(0x010f, 'Maker')]}), xmpSegment(xmp)), {xmp: true})
				assert.isBelow(Date.now() - start, 2000, xmp.slice(0, 200))
				// The rest of the file is still read.
				assert.equal(output.Make, 'Maker')
			}
		})

		it('a tag that says it has 4 billion values', async () => {
			let data = tiff({ifd0: [ascii(0x010f, 'Maker'), [0x0111, 3, Buffer.alloc(8), 0xffffffff]]})
			assert.equal((await parseBoth(data)).Make, 'Maker')
		})

		it('a block with 5000 damaged tags', async () => {
			let data = tiff({ifd0: [ascii(0x010f, 'Maker')], gps: Array.from({length: 5000}, () => [0x0002, 99, Buffer.alloc(4), 1])})
			let output = await parseBoth(jpeg(exifSegment(data)))
			assert.equal(output.Make, 'Maker')
			assert.isAtMost(output.errors.length, 25)
		})

		it('parts of the file that were not read are zero, not old memory', async () => {
			let exr = new exifr.Exifr({})
			await exr.read(await file(Buffer.alloc(300000, 1)))
			await exr.file.ensureChunk(290000, 10)
			assert.isTrue(exr.file.toUint8().slice(1000, 280000).every(byte => byte === 0))
			await exr.file.close()
		})

	})

	it('a Blob, also in Node.js', async () => {
		if (typeof Blob === 'undefined') return
		let data = jpeg(segment(0xe5, Buffer.alloc(65000)), segment(0xe5, Buffer.alloc(5000)), exifSegment({ifd0: [ascii(0x010f, 'Maker')]}))
		assert.equal((await parse(new Blob([data]))).Make, 'Maker')
	})

	it('closes the file after an error', async () => {
		let exr = new exifr.Exifr({silentErrors: false})
		await exr.read(await file(jpeg(exifSegment(Buffer.from('MM\0*\xff\xff\xff\xff', 'latin1')))))
		let error
		await exr.parse().catch(err => error = err)
		assert.exists(error)
		assert.isUndefined(exr.file.fh)
	})

	itModern('the headers of the user are not changed', async () => {
		let httpHeaders = {a: 'b'}
		await parse('http://127.0.0.1:1/', {httpHeaders}).catch(() => {})
		assert.deepEqual(httpHeaders, {a: 'b'})
	})

})
