import { BookMarked, Brain, BriefcaseBusiness, Cat, ChartNoAxesCombined, CodeXml, Dumbbell, FlaskConical, Globe, GraduationCap, Heart, Lightbulb, Music, NotebookPen, Palette, PenLine, Plane, Rocket, Sprout, Star, Utensils, Wallet, Wrench, Shapes, type LucideIcon } from "lucide-react";
import { isSpaceEmoji, isSpaceIconName, type SpaceIconName } from "../../src/spaces/limits.js";

const LINE_ICONS: Record<SpaceIconName, LucideIcon> = {
  pen: PenLine, notebook: NotebookPen, briefcase: BriefcaseBusiness, book: BookMarked, graduation: GraduationCap, palette: Palette,
  brain: Brain, lightbulb: Lightbulb, code: CodeXml, wrench: Wrench, flask: FlaskConical, chart: ChartNoAxesCombined,
  globe: Globe, plane: Plane, music: Music, utensils: Utensils, dumbbell: Dumbbell, wallet: Wallet,
  heart: Heart, cat: Cat, sprout: Sprout, star: Star, rocket: Rocket,
};

/** A space's icon: a line icon drawn as the sidebar's places are, an emoji, or the default (also for a value this page does not know). */
export function SpaceIcon({ icon }: { icon?: string | undefined }) {
  if (isSpaceEmoji(icon)) return <span aria-hidden="true" className="inline-flex size-4 shrink-0 items-center justify-center text-[14px] leading-none">{icon}</span>;
  const Line = isSpaceIconName(icon) ? LINE_ICONS[icon] : Shapes;
  return <Line aria-hidden="true" strokeWidth={1.75} className="size-4 shrink-0" />;
}
