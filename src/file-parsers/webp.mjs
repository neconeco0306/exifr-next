import {FileParserBase} from '../parser.mjs'
import {fileParsers} from '../plugins.mjs'


const HEADER_SIZE = 8 // 4 type + 4 length

// https://developers.google.com/speed/webp/docs/riff_container
// WebP is a RIFF file: 'RIFF', file size, 'WEBP' and then chunks. The metadata is usually after the image.
export class WebpFileParser extends FileParserBase {

	static type = 'webp'
	static exifOverXmp = true

	static canHandle(file, firstTwoBytes) {
		return firstTwoBytes === 0x5249 // 'RI'
			&& file.byteLength >= 12
			&& file.getString(0, 4) === 'RIFF'
			&& file.getString(8, 4) === 'WEBP'
	}

	async parse() {
		let {file, options} = this
		let wanted = {
			'EXIF': options.tiff.enabled,
			'XMP ': options.xmp.enabled,
			'ICCP': options.icc.enabled,
		}
		let offset = 12
		// No await in the condition of the loop, because the bundles for old browsers cannot do that.
		let readable = await this.ensureBytes(offset, HEADER_SIZE)
		while (readable) {
			let type = file.getString(offset, 4)
			let size = file.getUint32(offset + 4, true)
			let start = offset + HEADER_SIZE
			if (wanted[type] === true && size > 0) {
				let complete = await this.ensureBytes(start, size)
				if (complete) {
					wanted[type] = false
					this.addSegment(type, file.subarray(start, size))
				}
			}
			// Chunks start at even positions.
			offset = start + size + size % 2
			readable = await this.ensureBytes(offset, HEADER_SIZE)
		}
	}

	addSegment(type, chunk) {
		if (type === 'EXIF') {
			// Some programs write the header of the JPEG segment too.
			if (chunk.byteLength > 6 && chunk.getUint32(0) === 0x45786966)
				chunk = chunk.subarray(6)
			this.injectSegment('tiff', chunk)
		} else {
			this.injectSegment(type === 'ICCP' ? 'icc' : 'xmp', chunk)
		}
	}

}

fileParsers.set('webp', WebpFileParser)
