import {tagRevivers, createDictionary} from '../tags.mjs'
import {toAsciiString} from '../util/BufferView.mjs'
import {normalizeString} from '../util/helpers.mjs'


createDictionary(tagRevivers, ['ifd0', 'ifd1'], [
	[0xC68B, toAsciiString],
	[0x0132, reviveDate],

	// extensions
	[0x9c9b, reviveUcs2String],
	[0x9c9c, reviveUcs2String],
	[0x9c9d, reviveUcs2String],
	[0x9c9e, reviveUcs2String],
	[0x9c9f, reviveUcs2String],
])

createDictionary(tagRevivers, 'exif', [
	[0xA000, reviveVersion],
	[0x9000, reviveVersion],
	[0x9003, reviveDate],
	[0x9004, reviveDate],
	// https://github.com/MikeKovarik/exifr/issues/36
	[0xa002, unwrapExifSizeArray],
	[0xa003, unwrapExifSizeArray],
])

createDictionary(tagRevivers, 'gps', [
	[0x0000, val => Array.from(val).join('.')], // GPSVersionID
	[0x0007, val => Array.from(val).join(':')], // GPSTimeStamp
])

function unwrapExifSizeArray(arr) {
	if (typeof arr === 'object' && arr.length !== undefined)
		return arr[0]
	else
		return arr
}

function reviveVersion(bytes) {
	let array = Array.from(bytes).slice(1)
	if (array[1] > 0x0f)
		array = array.map(code => String.fromCharCode(code))
	if (array[2] === '0' || array[2] === 0) array.pop()
	return array.join('.')
}

// can be '2009-09-23 17:40:52 UTC' or '2010:07:06 20:45:12'
function reviveDate(string) {
	if (typeof string !== 'string') return undefined
	var [year, month, day, hours, minutes, seconds] = string.trim().split(/[-: ]/g).map(Number)
	// '0000:00:00 00:00:00' is how cameras without a clock say 'unknown'
	if (month === 0 || day === 0) return string
	var date = new Date(year, month - 1, day)
	if (!Number.isNaN(hours) && !Number.isNaN(minutes) && !Number.isNaN(seconds)) {
		date.setHours(hours)
		date.setMinutes(minutes)
		date.setSeconds(seconds)
	}
	if (Number.isNaN(+date))
		return string
	else
		return date
}

// Windows always writes these in little endian. Some programs use big endian. There, all latin letters start
// with a zero. Some Japanese letters do that in little endian too (U+4E00, U+3000), but not a whole text.
function reviveUcs2String(arg) {
	if (typeof arg === 'string') return arg
	let length = arg.length - arg.length % 2
	let letters = 0, zerosFirst = 0
	for (let i = 0; i < length; i += 2) {
		if (arg[i] === 0 && arg[i + 1] === 0) continue
		letters++
		if (arg[i] === 0) zerosFirst++
	}
	let le = letters < 3 || zerosFirst < letters
	let string = ''
	for (let i = 0; i < length; i += 2)
		string += String.fromCharCode(le ? mergeBytes(arg[i + 1], arg[i]) : mergeBytes(arg[i], arg[i + 1]))
	return normalizeString(string)
}

function mergeBytes(byte1, byte2) {
    return (byte1 << 8) | byte2
}