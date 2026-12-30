/**
 * The hero drawing: the Workspace as a line sketch, traced over the real
 * screenshot (`/screenshots/workspace-files.webp`, 1300 × 812 units here), so
 * that pulling the hem turns one into the other in place. Pure data and pure
 * functions, no DOM.
 */
export const SHOT = { w: 1300, h: 812 }
export const VIEW = { x: -30, y: -64, w: 1360, h: 936 }
/** Where the hem can hang, in viewBox x. */
export const HEM = { min: 0, max: 1300, start: 770 }

export type Tone = 'ink' | 'faint' | 'accent' | 'amber' | 'green' | 'red'
export interface Stroke {
  kind: 'line' | 'rect' | 'dot'
  /** line: x1,y1,x2,y2 · rect: x,y,w,h,r · dot: cx,cy,r */
  a: number[]
  tone: Tone
  w?: number
}

const line = (x1: number, y1: number, x2: number, y2: number, tone: Tone = 'ink', w?: number): Stroke => ({ kind: 'line', a: [x1, y1, x2, y2], tone, w })
const rect = (x: number, y: number, w: number, h: number, r = 8, tone: Tone = 'ink'): Stroke => ({ kind: 'rect', a: [x, y, w, h, r], tone })
const dot = (cx: number, cy: number, tone: Tone = 'ink', r = 5): Stroke => ({ kind: 'dot', a: [cx, cy, r], tone })
/** A word: a stroke as long as it is. */
const word = (x: number, y: number, w: number, tone: Tone = 'ink', width?: number) => line(x, y, x + w, y, tone, width)

/** The diff as in the screenshot: [first column, length, tone], one entry per line. */
const DIFF: [number, number, Tone][] = [
  [642, 388, 'ink'], [655, 294, 'ink'], [655, 128, 'ink'], [655, 281, 'red'], [655, 314, 'red'], [655, 98, 'red'],
  [655, 176, 'green'], [655, 394, 'green'], [655, 144, 'green'], [642, 6, 'ink'], [0, 0, 'ink'], [642, 364, 'ink'],
  [655, 306, 'ink'], [642, 6, 'ink'], [0, 0, 'green'], [642, 448, 'green'], [642, 280, 'green'], [655, 332, 'green'],
  [642, 6, 'green'], [0, 0, 'green'], [642, 293, 'green'], [655, 32, 'green'], [668, 221, 'green'], [655, 56, 'green'],
  [668, 78, 'green'], [655, 6, 'green'], [642, 6, 'green'],
]

function build(): Stroke[] {
  const o = 22 // the frame runs past its corners, as on a design sketch
  const s: Stroke[] = [
    line(-o, 0, 1300 + o, 0, 'ink', 1.6), line(-o, 812, 1300 + o, 812, 'ink', 1.6),
    line(0, -o, 0, 812 + o, 'ink', 1.6), line(1300, -o, 1300, 812 + o, 'ink', 1.6),
    ...Array.from({ length: 32 }, (_, i) => line(40 + i * 39, 824, 22 + i * 39, 842, 'faint')),
    // the task's window, its header and its panes
    rect(253, 10, 953, 792, 12), line(253, 87, 1206, 87), line(524, 93, 524, 783), rect(273, 93, 913, 690, 10, 'faint'),
    // sidebar
    dot(30, 35, 'accent', 6), word(45, 35, 45, 'ink', 1.8), rect(206, 22, 27, 27, 7, 'faint'), word(45, 65, 30, 'faint'),
    rect(36, 85, 20, 20, 5, 'amber'), word(60, 95, 54, 'ink', 1.8), line(35, 112, 35, 268, 'faint'),
    rect(53, 208, 180, 29, 9, 'accent'), rect(141, 214, 27, 16, 5, 'amber'), rect(147, 247, 27, 16, 5, 'amber'),
    rect(20, 691, 213, 35, 8), word(97, 709, 60), rect(20, 765, 212, 25, 7, 'faint'), rect(127, 767, 104, 21, 6, 'accent'),
    // header: the name, and the three modes
    word(276, 41, 91, 'ink', 2.4), word(276, 65, 137, 'faint'),
    rect(932, 34, 251, 33, 9, 'faint'), word(948, 50, 41, 'faint'), rect(1013, 37, 73, 26, 7, 'accent'), word(1025, 50, 26, 'accent'), word(1110, 50, 57, 'faint'),
    // what the task changed
    rect(286, 106, 84, 22, 7, 'faint'), word(296, 117, 41), word(382, 117, 34, 'faint'), word(284, 145, 98, 'faint'),
    rect(278, 190, 241, 25, 7, 'accent'),
    rect(284, 628, 229, 29, 7), rect(284, 665, 229, 56, 7), rect(451, 749, 62, 22, 7, 'accent'), rect(336, 749, 108, 22, 7, 'faint'),
    word(284, 735, 200, 'faint'), line(273, 549, 524, 549, 'faint'), word(291, 558, 58), word(278, 581, 40, 'faint'), word(302, 605, 45),
    // the file
    word(539, 111, 113), line(524, 131, 1186, 131, 'faint'), word(546, 148, 60), line(535, 159, 629, 159, 'accent', 2),
    line(524, 205, 1143, 205, 'faint'), word(541, 217, 305, 'faint'), line(1143, 205, 1143, 783, 'faint'),
  ]
  ;[127, 159, 190, 222, 255].forEach((y, i) => s.push(dot(35, y, i === 3 ? 'accent' : 'ink'), word(62, y, [28, 63, 77, 64, 77][i], 'ink', i === 3 ? 1.8 : undefined)))
  ;[[197, 159, 12], [181, 190, 13], [174, 222, 19], [180, 255, 13]].forEach(([x, y, w]) => s.push(word(x, y, w, 'green')))
  ;[190, 222, 255].forEach((y) => s.push(word(197, y, 12, 'red')))
  ;[[175, 54, 'amber'], [203, 60, 'amber'], [229, 89, 'green']].forEach(([y, w, tone]) =>
    s.push(rect(286, (y as number) - 8, 15, 15, 4, tone as Tone), word(309, y as number, w as number), word(499, y as number, 13, 'green')))
  DIFF.forEach(([x, w, tone], i) => {
    const y = 239 + i * 16.22
    s.push(word(tone === 'green' ? 584 : 549, y, 12, 'faint'))
    if (w) s.push(word(x, y, w, tone))
  })
  ;[30, 78, 125, 184, 243, 302, 349, 397, 444, 718, 765].forEach((y, i) => s.push(rect(1246, y - 7, 14, 14, 3), word([1234, 1225, 1235, 1229, 1239, 1242, 1229, 1224, 1220, 1237, 1242][i], y + 19, [37, 55, 36, 48, 27, 22, 47, 57, 65, 32, 21][i], 'faint')))
  return s
}
export const SKETCH: Stroke[] = build()

const f = (n: number) => n.toFixed(1)
const TOP = -40
const BOTTOM = 852

/** Where the hem hangs at height y; straight once pulled to an edge. */
export function hemX(hem: number, y: number): number {
  const v = (y - TOP) / (BOTTOM - TOP)
  const slack = Math.min(1, Math.max(0, Math.min(hem - HEM.min, HEM.max - hem) / 160))
  return hem + slack * (20 * Math.sin(v * 5.2 + hem * 0.009) + 8 * Math.sin(v * 13 + 1.3) - 30 * v * v)
}
export function hemLine(hem: number): string {
  let d = ''
  for (let y = TOP; y <= BOTTOM; y += 10) d += `${d ? 'L' : 'M'}${f(hemX(hem, y))} ${y}`
  return d
}
/** Everything left of the hem (the app), or right of it (the sketch). */
export function side(hem: number, which: 'app' | 'sketch'): string {
  const x = which === 'app' ? VIEW.x : VIEW.x + VIEW.w
  return `${hemLine(hem)}L${x} ${BOTTOM}L${x} ${TOP}Z`
}
