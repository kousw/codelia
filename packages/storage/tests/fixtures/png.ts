import { crc32, deflateSync } from "node:zlib";

const chunk = (name: string, data: Buffer): Buffer => {
	const chunk = Buffer.alloc(12 + data.length);
	chunk.writeUInt32BE(data.length);
	chunk.write(name, 4, "ascii");
	data.copy(chunk, 8);
	chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
	return chunk;
};

export const fixturePng = (
	width: number,
	height: number,
	pixel?: (rows: Buffer, offset: number) => void,
): Buffer => {
	const channels = pixel ? 4 : 3;
	const stride = width * channels + 1;
	const rows = Buffer.alloc(stride * height);
	if (pixel) {
		for (let row = 0; row < height; row++)
			for (let column = 0; column < width; column++)
				pixel(rows, row * stride + 1 + column * channels);
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = pixel ? 6 : 2;
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", Buffer.alloc(0)),
	]);
};
