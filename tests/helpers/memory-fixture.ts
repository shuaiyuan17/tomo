import type { WebMemoryChecks, WebMemoryFile, WebMemoryFileCard, WebMemoryOverview, WebMemoryPerson } from "../../src/web/protocol.js";

const HOUR = 3_600_000, DAY = 24 * HOUR;

/** A memory with something in every section of the Study's Memory page, and the loop's marks on some of it. Synthetic. */
export function memoryOverviewFixture(now: number): WebMemoryOverview {
  const topic = (path: string, daysAgo: number, description?: string, marks?: WebMemoryFileCard["marks"]): WebMemoryFileCard =>
    ({ path, modifiedAt: now - daysAgo * DAY, ...(description ? { description } : { descriptionProblem: "missing" as const }), ...(marks ? { marks } : {}) });
  const person = (file: string, name: string, daysAgo: number, rest: Partial<WebMemoryPerson>): WebMemoryPerson =>
    ({ path: `people/${file}.md`, name, aliases: [], channels: [], modifiedAt: now - daysAgo * DAY, ...rest });
  return {
    you: {
      core: { path: "MEMORY.md", modifiedAt: now - 2 * HOUR, lines: 118, softLines: 200, bytes: 9_400, softBytes: 16_384, hiddenLines: 2,
        preview: ["Lives in Seattle and brews a pour-over first thing.", "Aisle seats, no red-eye flights.", "Wednesday evenings are for climbing: keep them free."], marks: { changedAt: now - 2 * HOUR, openChecks: 0 } },
      person: person("alex", "Alex Chen", 3, { aliases: ["Al"], timezone: "America/Los_Angeles", channels: ["imessage", "telegram"] }),
    },
    people: [
      person("mika", "Mika Tanaka", 0.2, { aliases: ["Mi-chan"], timezone: "Asia/Tokyo", channels: ["imessage", "telegram"], excerpt: "Hiking partner. Does not eat cilantro.", marks: { changedAt: now - 5 * HOUR, openChecks: 0 } }),
      person("priya", "Priya Nair", 5, { timezoneInvalid: true, channels: ["telegram"], excerpt: "Runs the book club." }),
      person("sam", "Sam Okafor", 8, { aliases: ["Sammy", "S."], timezone: "Europe/London", channels: ["imessage"], excerpt: "Climbing crew; owns the second rope and the big tent." }),
      person("joe", "Joe Zhou", 9, { timezone: "America/Los_Angeles", channels: ["imessage"], excerpt: "Next-door neighbour, weekend tennis." }),
      person("lin", "Lin Xiaoman", 12, { aliases: ["Mandy"], timezone: "Asia/Shanghai", excerpt: "College friend with a corgi called Mochi." }),
      person("noor", "Noor Haddad", 20, { timezone: "Europe/Berlin", channels: ["telegram"], excerpt: "Garden co-op treasurer." }),
      person("eli", "Eli Brandt", 31, { channels: ["telegram"], excerpt: "Plumber. Prefers a call to a text." }),
    ],
    groups: [
      { dir: "telegram_-100111.3b1f9a77c2d0", title: "Weekend climbing crew — Yosemite trip planning 2027 (carpool, gear, permits)", channel: "telegram", files: 4, modifiedAt: now - 3 * HOUR, marks: { changedAt: now - 3 * HOUR, openChecks: 1 } },
      { dir: "telegram_-2.91c0aa5e7f12", title: "Book club", channel: "telegram", files: 2, modifiedAt: now - 4 * DAY },
      { dir: "imessage_any___chat123.5d20c1b4a9e3", title: "Family 👪", channel: "imessage", files: 1, modifiedAt: now - 9 * DAY },
      { dir: "imessage_any___9be0c51cf", files: 1, modifiedAt: now - 60 * DAY },
    ],
    topics: [
      topic("coffee.md", 0.1, "Pour-over settings and the beans in rotation; read before changing a recipe or buying beans.", { changedAt: now - 2 * HOUR, openChecks: 1 }),
      topic("travel.md", 1, "Travel preferences and trips already booked; read when planning or changing a trip.", { changedAt: now - DAY, openChecks: 0 }),
      topic("food-spots.md", 2, "Places eaten at, with a score; read before recommending a restaurant."),
      topic("setup.md", 4, "How Tomo is set up on this machine, and the traps already found."),
      topic("gift-ideas.md", 6, "Gift ideas for friends and family, by person."),
      topic("garden.md", 8, "The three raised beds: what is planted where, and the watering schedule through the summer and into the first frost."),
      topic("ideas.md", 14),
      topic("health.md", 21, "Appointments, prescriptions to renew and the dentist's recall dates."),
      topic("reading.md", 40, "Books read and to read."),
    ],
    folders: [
      { path: "projects", description: "One file a project: its design notes and a one-line status.", files: 3, modifiedAt: now - 3 * HOUR, dated: false, marks: { changedAt: now - 3 * HOUR, openChecks: 0 } },
      { path: "sop", description: "Repeatable procedures, one a file; read the one that fits before doing the thing.", files: 5, modifiedAt: now - 5 * DAY, dated: false },
      { path: "technote", files: 2, modifiedAt: now - 13 * DAY, dated: false },
      { path: "rabbit-holes", files: 1, modifiedAt: now - 40 * DAY, dated: false },
    ],
    journals: [{ path: "journal", files: 41, latest: "journal/2026-11-14.md", recent: [14, 13, 12, 11, 10, 9, 8, 7].map((day) => `journal/2026-11-${String(day).padStart(2, "0")}.md`) }],
    other: { files: 3, folders: ["incoming-files", "outgoing-images"], archived: 6 },
    loop: { lastRunAt: now - 11 * HOUR, checked: 14, waiting: 2, open: 2, parked: 1, waitingOwner: 0, changedToday: 3, outside: 1, noDescription: 1 },
    truncated: false, missing: false,
  };
}

/** A topic file with frontmatter, source tags and dates, two lines changed today and one a finding points at. */
export function memoryFileFixture(now: number): WebMemoryFile {
  const content = [
    "---", "description: Pour-over settings and the beans in rotation; read before changing a recipe or buying beans.", "updated: 2026-11-14", "---",
    "# Coffee", "",
    "What is in the cupboard and how it is brewed. Recipes change slowly: a new one stays here only after a week of mornings that went well.", "",
    "## Beans in rotation", "",
    "- 2026-11-14 [said] Opened the washed Ethiopian, roasted 11/05. Rest it until 11/15 before brewing.",
    "- 2026-11-02 [said] The Kenyan is finished: too sharp, not buying it again.",
    "- 2026-10-20 [inferred] Going to try the new Gesha at the shop next week.", "",
    "## Recipe", "",
    "- 2026-11-14 [said] V60: 15 g of coffee, 240 g of water at 92 °C, three pours, 2:30 in all.",
    "- 2026-10-08 [from:group] Mandy says iced pour-over is better at 1:10.", "",
    "| Brewer | Dose | Water | Time |", "| --- | --- | --- | --- |", "| V60 | 15 g | 240 g | 2:30 |", "| AeroPress | 14 g | 200 g | 1:45 |", "",
  ].join("\n");
  return {
    path: "coffee.md", content, modifiedAt: now - 2 * HOUR, hiddenLines: 1, category: "topic",
    description: "Pour-over settings and the beans in rotation; read before changing a recipe or buying beans.",
    marks: {
      changed: [{ from: 11, to: 11, at: now - 2 * HOUR, origin: "turn" }, { from: 17, to: 17, at: now - 2 * HOUR, origin: "turn" }],
      checks: [{ id: 7, lens: "temporal", verdict: "fail", status: "open", createdAt: now - 10 * HOUR, from: 13, to: 13 }],
    },
  };
}

/** A people record: its fields above its notes. */
export function memoryPersonFixture(now: number): WebMemoryFile {
  const person = memoryOverviewFixture(now).people[0]!;
  return {
    path: person.path, modifiedAt: person.modifiedAt, hiddenLines: 0, category: "person", person,
    content: "---\nname: Mika Tanaka\naliases: Mi-chan\ntimezone: Asia/Tokyo\nbirthday: 03-14\n---\nHiking partner. Does not eat cilantro.\n\n- 2026-11-14 [said] Wants to do Rattlesnake Ledge before the snow.\n- 2026-09-30 [said] Moved to Tokyo for a year; back next autumn.\n",
    marks: { changed: [{ from: 9, to: 9, at: now - 5 * HOUR, origin: "turn" }], checks: [] },
  };
}

/** The findings still to handle: two files, three findings. */
export function memoryChecksFixture(now: number): WebMemoryChecks {
  return { truncated: false, checks: [
    { id: 7, path: "coffee.md", lens: "temporal", verdict: "fail", status: "open", createdAt: now - 10 * HOUR },
    { id: 8, path: "groups/telegram_-100111.3b1f9a77c2d0/notes.md", lens: "placement", verdict: "hold", status: "waiting-owner", createdAt: now - 10 * HOUR },
    { id: 5, path: "groups/telegram_-100111.3b1f9a77c2d0/notes.md", lens: "evidence", verdict: "fail", status: "parked", createdAt: now - 34 * HOUR },
  ] };
}
