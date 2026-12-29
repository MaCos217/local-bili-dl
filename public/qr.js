(() => {
  'use strict';

  // ISO/IEC 18004 QR Code Encoder (Byte Mode, Error Correction Level L, Versions 1..12)
  // Capacity: up to 367 UTF-8 bytes (Bilibili login QR URLs are typically ~100-140 bytes).

  const ALIGNMENT_POSITIONS = [
    [],
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
    [6, 30, 54],
    [6, 32, 58],
  ];

  // [ecPerBlock, [[blockCount, dataCodewords], ...]] for EC Level L (Versions 1..12)
  const RS_BLOCKS_L = [
    null,
    [7, [[1, 19]]],
    [10, [[1, 34]]],
    [15, [[1, 55]]],
    [20, [[1, 80]]],
    [26, [[1, 108]]],
    [18, [[2, 68]]],
    [20, [[2, 78]]],
    [24, [[2, 97]]],
    [30, [[2, 116]]],
    [18, [[2, 68], [2, 69]]],
    [20, [[4, 81]]],
    [24, [[2, 92], [2, 93]]],
  ];

  // GF(256) lookup tables with primitive polynomial 0x11d
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i += 1) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j += 1) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeRemainder(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i += 1) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j += 1) {
        rem[j] = rem[j + 1];
      }
      rem[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j += 1) {
          rem[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return rem;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(str));
    }
    const encoded = unescape(encodeURIComponent(str));
    const out = new Array(encoded.length);
    for (let i = 0; i < encoded.length; i += 1) out[i] = encoded.charCodeAt(i);
    return out;
  }

  function totalDataCodewords(version) {
    const spec = RS_BLOCKS_L[version];
    let sum = 0;
    for (const [count, dataLen] of spec[1]) sum += count * dataLen;
    return sum;
  }

  function chooseVersion(byteLen) {
    for (let v = 1; v < RS_BLOCKS_L.length; v += 1) {
      const countBits = v <= 9 ? 8 : 16;
      const neededBits = 4 + countBits + byteLen * 8;
      if (neededBits <= totalDataCodewords(v) * 8) return v;
    }
    throw new Error(`二维码内容过长（${byteLen} 字节），超出支持上限`);
  }

  function buildCodewords(bytes, version) {
    const totalData = totalDataCodewords(version);
    const totalBits = totalData * 8;
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i -= 1) {
        bits.push((val >>> i) & 1);
      }
    };

    // Mode indicator: Byte mode = 0100
    pushBits(0b0100, 4);
    // Character count indicator
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);

    // Terminator (up to 4 zero bits)
    const termLen = Math.min(4, totalBits - bits.length);
    for (let i = 0; i < termLen; i += 1) bits.push(0);
    // Pad to byte boundary
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
      dataBytes.push(byte);
    }

    // Pad codewords 0xEC, 0x11 alternating
    let padToggle = true;
    while (dataBytes.length < totalData) {
      dataBytes.push(padToggle ? 0xec : 0x11);
      padToggle = !padToggle;
    }

    // Split into RS blocks and interleave
    const [ecLen, groups] = RS_BLOCKS_L[version];
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    let maxDataLen = 0;
    for (const [count, dataLen] of groups) {
      if (dataLen > maxDataLen) maxDataLen = dataLen;
      for (let b = 0; b < count; b += 1) {
        const block = dataBytes.slice(offset, offset + dataLen);
        offset += dataLen;
        dataBlocks.push(block);
        ecBlocks.push(rsComputeRemainder(block, ecLen));
      }
    }

    const result = [];
    for (let i = 0; i < maxDataLen; i += 1) {
      for (const block of dataBlocks) {
        if (i < block.length) result.push(block[i]);
      }
    }
    for (let i = 0; i < ecLen; i += 1) {
      for (const ec of ecBlocks) {
        result.push(ec[i]);
      }
    }
    return result;
  }

  function createMatrix(size) {
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
    return { size, modules, isFunc };
  }

  function setFunc(grid, r, c, dark) {
    if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) return;
    grid.modules[r][c] = dark ? 1 : 0;
    grid.isFunc[r][c] = 1;
  }

  function drawFinder(grid, top, left) {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(grid, r, c, dark);
      }
    }
  }

  function drawAlignment(grid, centerR, centerC) {
    for (let dr = -2; dr <= 2; dr += 1) {
      for (let dc = -2; dc <= 2; dc += 1) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFunc(grid, centerR + dr, centerC + dc, dist !== 1);
      }
    }
  }

  function computeFormatBits(mask) {
    // EC Level L = 01
    const data = (0b01 << 3) | (mask & 7);
    let rem = data;
    for (let i = 0; i < 10; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function drawFormatBits(grid, mask) {
    const bits = computeFormatBits(mask);
    const s = grid.size;

    // Top-left around finder
    for (let i = 0; i <= 5; i += 1) setFunc(grid, 8, i, ((bits >>> (14 - i)) & 1) !== 0);
    setFunc(grid, 8, 7, ((bits >>> 8) & 1) !== 0);
    setFunc(grid, 8, 8, ((bits >>> 7) & 1) !== 0);
    setFunc(grid, 7, 8, ((bits >>> 6) & 1) !== 0);
    for (let i = 9; i < 15; i += 1) setFunc(grid, 14 - i, 8, ((bits >>> (14 - i)) & 1) !== 0);

    // Bottom-left and top-right
    for (let i = 0; i < 7; i += 1) setFunc(grid, s - 1 - i, 8, ((bits >>> (14 - i)) & 1) !== 0);
    for (let i = 7; i < 15; i += 1) setFunc(grid, 8, s - 15 + i, ((bits >>> (14 - i)) & 1) !== 0);
    // Dark module
    setFunc(grid, s - 8, 8, true);
  }

  function drawVersionBits(grid, version) {
    if (version < 7) return;
    let rem = version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const bits = (version << 12) | rem;
    const s = grid.size;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = s - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(grid, a, b, dark);
      setFunc(grid, b, a, dark);
    }
  }

  function drawFunctionPatterns(grid, version) {
    const s = grid.size;
    // Timing patterns
    for (let i = 0; i < s; i += 1) {
      setFunc(grid, 6, i, i % 2 === 0);
      setFunc(grid, i, 6, i % 2 === 0);
    }
    // Finder patterns + separators
    drawFinder(grid, 0, 0);
    drawFinder(grid, 0, s - 7);
    drawFinder(grid, s - 7, 0);

    // Alignment patterns
    const pos = ALIGNMENT_POSITIONS[version];
    for (let i = 0; i < pos.length; i += 1) {
      for (let j = 0; j < pos.length; j += 1) {
        if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) {
          continue;
        }
        drawAlignment(grid, pos[i], pos[j]);
      }
    }

    // Reserve format & version areas
    drawFormatBits(grid, 0);
    drawVersionBits(grid, version);
  }

  function placeCodewords(grid, codewords) {
    const s = grid.size;
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;

    for (let right = s - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < s; vert += 1) {
        const r = upward ? (s - 1 - vert) : vert;
        for (let j = 0; j < 2; j += 1) {
          const c = right - j;
          if (grid.isFunc[r][c]) continue;
          let dark = 0;
          if (bitIdx < totalBits) {
            dark = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx += 1;
          }
          grid.modules[r][c] = dark;
        }
      }
      upward = !upward;
    }
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return ((r + c) % 2) === 0;
      case 1: return (r % 2) === 0;
      case 2: return (c % 3) === 0;
      case 3: return ((r + c) % 3) === 0;
      case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) % 2) === 0;
      case 5: return (((r * c) % 2) + ((r * c) % 3)) === 0;
      case 6: return ((((r * c) % 2) + ((r * c) % 3)) % 2) === 0;
      case 7: return ((((r + c) % 2) + ((r * c) % 3)) % 2) === 0;
      default: return false;
    }
  }

  function applyMask(grid, mask) {
    const s = grid.size;
    for (let r = 0; r < s; r += 1) {
      for (let c = 0; c < s; c += 1) {
        if (!grid.isFunc[r][c] && maskBit(mask, r, c)) {
          grid.modules[r][c] ^= 1;
        }
      }
    }
  }

  function penaltyScore(grid) {
    const s = grid.size;
    const m = grid.modules;
    let score = 0;

    // Rule 1: runs of 5+ same color in rows and cols
    for (let r = 0; r < s; r += 1) {
      let runColor = m[r][0];
      let runLen = 1;
      for (let c = 1; c < s; c += 1) {
        if (m[r][c] === runColor) {
          runLen += 1;
        } else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runColor = m[r][c];
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    for (let c = 0; c < s; c += 1) {
      let runColor = m[0][c];
      let runLen = 1;
      for (let r = 1; r < s; r += 1) {
        if (m[r][c] === runColor) {
          runLen += 1;
        } else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runColor = m[r][c];
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }

    // Rule 2: 2x2 blocks
    for (let r = 0; r < s - 1; r += 1) {
      for (let c = 0; c < s - 1; c += 1) {
        const v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) {
          score += 3;
        }
      }
    }

    // Rule 4: dark/light balance
    let darkCount = 0;
    for (let r = 0; r < s; r += 1) {
      for (let c = 0; c < s; c += 1) darkCount += m[r][c];
    }
    const total = s * s;
    const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
    score += k * 10;

    return score;
  }

  function encode(text) {
    const bytes = utf8Bytes(String(text || ''));
    const version = chooseVersion(bytes.length);
    const size = version * 4 + 17;
    const codewords = buildCodewords(bytes, version);

    const grid = createMatrix(size);
    drawFunctionPatterns(grid, version);
    placeCodewords(grid, codewords);

    let bestMask = 0;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask += 1) {
      applyMask(grid, mask);
      drawFormatBits(grid, mask);
      const score = penaltyScore(grid);
      if (score < bestScore) {
        bestScore = score;
        bestMask = mask;
      }
      applyMask(grid, mask);
    }
    applyMask(grid, bestMask);
    drawFormatBits(grid, bestMask);

    return { version, size, modules: grid.modules };
  }

  function toSvg(text, options = {}) {
    const margin = Number.isInteger(options.margin) ? options.margin : 4;
    const fg = options.fg || '#0b0d12';
    const bg = options.bg || '#ffffff';
    const { size, modules } = encode(text);
    const dim = size + margin * 2;
    const parts = [];
    for (let r = 0; r < size; r += 1) {
      const y = r + margin;
      for (let c = 0; c < size; c += 1) {
        if (modules[r][c]) {
          parts.push(`M${c + margin},${y}h1v1h-1z`);
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img" aria-label="B站扫码登录二维码"><rect width="${dim}" height="${dim}" fill="${bg}"/><path d="${parts.join('')}" fill="${fg}"/></svg>`;
  }

  const api = { encode, toSvg };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    window.BiliQR = api;
  }
})();
