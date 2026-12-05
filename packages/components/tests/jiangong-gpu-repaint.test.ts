import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 监工看板常驻在长官屏幕上：毛玻璃（backdrop-blur）和 ping/pulse 动画会让 GPU 每帧重绘整块区域，
// 卡一多就卡顿、发热。看板里一律用不透明底色和静态圆点。
const dir = join(dirname(fileURLToPath(import.meta.url)), '../src/components/jiangong');
const GPU_HEAVY = /\b(backdrop-blur(?:-[a-z0-9]+)?|animate-ping|animate-pulse)\b/g;

describe('jiangong board has no GPU repaint storm', () => {
  it('uses no backdrop-blur or ping/pulse animation in jiangong components', () => {
    const hits = readdirSync(dir)
      .filter((f) => /\.tsx?$/.test(f))
      .flatMap((f) =>
        readFileSync(join(dir, f), 'utf8')
          .split('\n')
          .flatMap((line, i) => (line.match(GPU_HEAVY) ?? []).map((m) => `${f}:${i + 1} ${m}`))
      );
    expect(hits).toEqual([]);
  });
});
