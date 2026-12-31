import {fileParsers} from '../plugins.mjs'
import {FileParserBase} from '../parser.mjs'
// Only HEIC uses BufferView.getUint64
import '../util/BufferView-get64.mjs'
import {throwError} from '../util/helpers.mjs'


// 4 length + 4 kind + 8 (not always) for additional 64b length field
const boxHeaderLength = 16

// boxes with full head: meta, iinf, iref

export class IsoBmffParser extends FileParserBase {

	parseBoxes(offset = 0, end = this.file.byteLength) {
		let boxes = []
		while (offset + 8 <= end) {
			let box = this.parseBoxHead(offset)
			boxes.push(box)
			// 0 = until the end of the file. Other small numbers are damage, and would never end.
			if (!(box.length >= 8)) break
			offset += box.length
		}
		return boxes
	}

	parseSubBoxes(box) {
		let end = box.length === 0 ? this.file.byteLength : box.offset + box.length
		box.boxes = this.parseBoxes(box.start, Math.min(end, this.file.byteLength))
	}

	findBox(box, kind) {
		if (box.boxes === undefined) this.parseSubBoxes(box)
		return box.boxes.find(box => box.kind === kind)
	}

	parseBoxHead(offset) {
		let length = this.file.getUint32(offset)
		let kind   = this.file.getString(offset + 4, 4)
		let start  = offset + 8 // 4+4 bytes
		// length can be larger than 32b number in which case it is the first 64bits after header
		if (length === 1) {
			length = this.file.getUint64(offset + 8)
			start += 8
		}
		return {offset, length, kind, start}
	}

	parseBoxFullHead(box) {
		// ISO boxes come in 'old' and 'full' variants.
		// The 'full' variant also contains version and flags information.
		if (box.version !== undefined) return
		let vflags = this.file.getUint32(box.start)
		box.version = vflags >> 24
		box.start += 4
	}

}

export class HeifFileParser extends IsoBmffParser {

	static exifOverXmp = true

	// NOTE: most parsers check if bytes 4-8 are 'ftyp' and then if 8-12 is one of heic/heix/hevc/hevx/heim/heis/hevm/hevs/mif1/msf1
	//       but bytes 20-24 are actually always 'heic' for all of these formats
	static canHandle(file, firstTwoBytes) {
		// The file starts with 4 byte FTYP number. The value is unlikely more than 30, let alone 2^32 FTYPs.
		// So it's safe to assume that if first two bytes are 0, then this is HEIC.
		if (firstTwoBytes !== 0) return false
		if (file.byteLength < 16 || file.getString(4, 4) !== 'ftyp') return false
		// iOS 18 writes 52 bytes and more, because of the additional brands of HDR photos.
		let ftypLength = Math.min(file.getUint32(0), file.byteLength)
		if (this.brands.includes(file.getString(8, 4))) return true
		for (let offset = 16; offset + 4 <= ftypLength; offset += 4)
			if (file.getString(offset, 4) === this.type) return true
		return false
	}

	async parse() {
		let nextBoxOffset = this.file.getUint32(0)
		await this.ensureBytes(nextBoxOffset, boxHeaderLength)
		let meta = this.parseBoxHead(nextBoxOffset)
		while (meta.kind !== 'meta') {
			// Damaged files can have a box without a length. It would never end.
			if (!(meta.length >= 8)) throwError('Invalid HEIF file: no meta box')
			nextBoxOffset += meta.length
			if (!await this.ensureBytes(nextBoxOffset, 8)) throwError('Invalid HEIF file: no meta box')
			await this.ensureBytes(nextBoxOffset, boxHeaderLength)
			meta = this.parseBoxHead(nextBoxOffset)
		}
		await this.ensureBytes(meta.offset, meta.length)
		this.parseBoxFullHead(meta)
		this.parseSubBoxes(meta)
		if (this.options.icc.enabled)  await this.attempt('findIcc', meta)
		if (this.options.tiff.enabled) await this.attempt('findExif', meta)
		if (this.options.xmp.enabled)  await this.attempt('findXmp', meta)
	}

	async registerSegment(key, offset, length) {
		if (!await this.ensureBytes(offset, length)) throwError(`Segment unreachable: ${key}`)
		let chunk = this.file.subarray(offset, length)
		this.createParser(key, chunk)
	}
	async findIcc(meta) {
		let iprp = this.findBox(meta, 'iprp')
		if (iprp === undefined) return
		let ipco = this.findBox(iprp, 'ipco')
		if (ipco === undefined) return
		// There can be more than one colr box. Only these two types have an ICC profile inside.
		if (ipco.boxes === undefined) this.parseSubBoxes(ipco)
		let colr = ipco.boxes.filter(box => {
			if (box.kind !== 'colr' || !(box.length > 12)) return false
			let type = this.file.getString(box.start, 4)
			return type === 'prof' || type === 'rICC'
		})[0]
		if (colr === undefined) return
		await this.registerSegment('icc', colr.start + 4, colr.length - (colr.start - colr.offset) - 4)
	}

	async findExif(meta) {
		let extent = this.findItem(meta, 'Exif')
		if (extent === undefined) return
		let [exifOffset, exifLength] = extent
		if (!await this.ensureBytes(exifOffset, 4)) throwError('Exif is outside of the file')
		let nameSize = this.file.getUint32(exifOffset)
		let extentContentShift = 4 + nameSize
		if (extentContentShift >= exifLength) throwError('Invalid Exif in HEIF file')
		await this.registerSegment('tiff', exifOffset + extentContentShift, exifLength - extentContentShift)
	}

	async findXmp(meta) {
		let extent = this.findItem(meta, 'mime', 'application/rdf+xml')
		if (extent === undefined) return
		await this.registerSegment('xmp', extent[0], extent[1])
	}

	// Returns offset and length of the item in the file.
	findItem(meta, type, contentType) {
		let iinf = this.findBox(meta, 'iinf')
		if (iinf === undefined) return
		let iloc = this.findBox(meta, 'iloc')
		if (iloc === undefined) return
		let itemId = this.findItemIdInIinf(iinf, type, contentType)
		if (itemId === undefined) return
		return this.findExtentInIloc(iloc, itemId, this.findBox(meta, 'idat'))
	}

	findItemIdInIinf(box, wantedType, wantedContentType) {
		this.parseBoxFullHead(box)
		let countSize = box.version === 0 ? 2 : 4
		let offset = box.start + countSize
		let end = box.offset + box.length
		let infe, infeOffset, idSize, name
		while (offset + 12 <= end) {
			infe = this.parseBoxHead(offset)
			if (!(infe.length >= 8)) return
			this.parseBoxFullHead(infe)
			infeOffset = infe.start
			if (infe.version >= 2) {
				idSize = infe.version === 3 ? 4 : 2
				name = this.file.getString(infeOffset + idSize + 2, 4)
				if (name === wantedType) {
					let stringsOffset = infeOffset + idSize + 6
					let strings = this.file.getUint8Array(stringsOffset, Math.max(0, infe.offset + infe.length - stringsOffset))
					// item name, null, content type, null
					let contentType = String.fromCharCode.apply(null, Array.from(strings).slice(0, 1000)).split('\0')[1]
					if (wantedContentType === undefined || contentType === wantedContentType)
						return this.file.getUintBytes(infeOffset, idSize)
				}
			}
			offset += infe.length
		}
	}

	get8bits(offset) {
		let n = this.file.getUint8(offset)
		let n0 = n >> 4
		let n1 = n & 0xf
		return [n0, n1]
	}

	findExtentInIloc(box, wantedLocId, idat) {
		this.parseBoxFullHead(box)
		let offset = box.start
		let [offsetSize, lengthSize]    = this.get8bits(offset++)
		let [baseOffsetSize, indexSize] = this.get8bits(offset++)
		let itemIdSize = box.version === 2 ? 4 : 2
		let constMethodSize = box.version === 1 || box.version === 2 ? 2 : 0
		let extentSize = indexSize + offsetSize + lengthSize
		let itemCountSize = box.version === 2 ? 4 : 2
		let itemCount = this.file.getUintBytes(offset, itemCountSize)
		offset += itemCountSize
		while (itemCount--) {
			let itemId = this.file.getUintBytes(offset, itemIdSize)
			offset += itemIdSize
			// 0 = offset in the file, 1 = offset in the idat box, 2 = offset in another item
			let constMethod = constMethodSize === 0 ? 0 : this.file.getUint16(offset) & 0xf
			offset += constMethodSize + 2 // construction_method + data_reference_index
			let baseOffset = this.file.getUintBytes(offset, baseOffsetSize) || 0
			offset += baseOffsetSize
			let extentCount = this.file.getUint16(offset)
			offset += 2
			if (itemId === wantedLocId) {
				if (extentCount > 1) {
					console.warn(`ILOC box has more than one extent but we're only processing one\nPlease create an issue at https://github.com/neconeco0306/exifr-next with this file`)
					// iloc contains items array, each of which contains extents.
					// theres usually only one extent in each item but if there's more
				}
				if (extentCount === 0 || constMethod > 1) return
				if (constMethod === 1) {
					if (idat === undefined) return
					baseOffset += idat.start
				}
				return [
					// extent offset
					baseOffset + (this.file.getUintBytes(offset + indexSize, offsetSize) || 0),
					// extent length
					this.file.getUintBytes(offset + indexSize + offsetSize, lengthSize),
				]
			}
			offset += extentCount * extentSize
		}
	}

}

export class HeicFileParser extends HeifFileParser {
	static type = 'heic'
	static brands = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx']
}

export class AvifFileParser extends HeifFileParser {
	static type = 'avif'
	static brands = ['avif', 'avis']
}

fileParsers.set('heic', HeicFileParser)
fileParsers.set('avif', AvifFileParser)