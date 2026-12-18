export function wavPcm(wav) {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Bad WAV');
  const size = wav.readUInt32LE(4);
  if (size !== wav.length - 8 && size !== 0xffffffff) throw new Error('Bad RIFF size');
  let fmt = false;
  for (let at = 12; at + 8 <= wav.length;) {
    const kind = wav.toString('ascii', at, at + 4);
    let length = wav.readUInt32LE(at + 4);
    if (kind === 'data' && length === 0xffffffff && size === 0xffffffff) length = wav.length - at - 8;
    const data = wav.subarray(at + 8, at + 8 + length);
    if (data.length !== length) throw new Error('Truncated WAV');
    if (kind === 'fmt ' && data.length >= 16) fmt = data.readUInt16LE(0) === 1 &&
      data.readUInt16LE(2) === 1 && data.readUInt32LE(4) === 16000 && data.readUInt32LE(8) === 32000 &&
      data.readUInt16LE(12) === 2 && data.readUInt16LE(14) === 16;
    if (kind === 'data' && fmt && length % 2 === 0) return data;
    at += 8 + length + (length % 2);
  }
  throw new Error('WAV is not verified mono PCM16');
}
