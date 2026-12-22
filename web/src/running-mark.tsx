/**
 * In front of a running step: Tomo's own ring, drawing itself. The accent
 * colour and the motion both say "working"; with reduced motion it is the
 * still ring, and the title still shimmers.
 */
const MARK_PATH = "M 32 14 C 36 20, 32 32, 20 32 C 8 32, 5 22, 10 14 C 14 7, 26 6, 30 12";
/** One turn of the ring as a strip of stills: drawn (to 55 %), then wiped from where it began. Moving the strip is a transform; animating the stroke itself would repaint the page every frame. */
const FRAMES = 114;
const ease = (x: number) => { // cubic-bezier(0.45, 0.05, 0.3, 0.95)
  let lo = 0, hi = 1;
  const at = (u: number, a: number, b: number) => 3 * u * (1 - u) ** 2 * a + 3 * u * u * (1 - u) * b + u ** 3;
  for (let i = 0; i < 20; i++) { const mid = (lo + hi) / 2; if (at(mid, 0.45, 0.3) < x) lo = mid; else hi = mid; }
  return at(lo, 0.05, 0.95);
};
const STRIP = Array.from({ length: FRAMES }, (_, i) => {
  const x = i / FRAMES;
  return <path key={i} pathLength={100} d={MARK_PATH} transform={`translate(0 ${i * 40})`} strokeDasharray={100} strokeDashoffset={(x < 0.55 ? 100 - 100 * ease(x / 0.55) : -100 * ease((x - 0.55) / 0.45)).toFixed(1)} />;
});
export function RunningMark() {
  return <span aria-hidden="true" data-slot="running-mark" className="relative block size-3.5 overflow-hidden [&_svg]:fill-none [&_svg]:stroke-primary [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-width:4.5]">
    <svg viewBox="0 0 40 40" className="absolute inset-0 opacity-25 motion-reduce:opacity-100"><path d={MARK_PATH} /></svg>
    <svg viewBox={`0 0 40 ${FRAMES * 40}`} className="absolute inset-x-0 top-0 h-[11400%]! w-full animate-mark motion-reduce:hidden">{STRIP}</svg></span>;
}
