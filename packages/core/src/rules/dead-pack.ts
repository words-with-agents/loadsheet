import type { Finding, Line } from "@loadsheet/schema";
import { removeFixes, uniqueFixes } from "../fixes.ts";
import { byWaste, defineRule, type Install, type RuleSheet } from "./rule.ts";

/** A line of the pack's on one sheet, and its installs from the pack. */
interface Member {
  line: Line;
  installs: Install[];
  /** Whether its listings are the pack's: every install of it is, and every machine of its line holds one. */
  own: boolean;
  listed: boolean;
}

interface Hit {
  sheet: RuleSheet;
  members: Member[];
}

/**
 * A pack none of whose skills on a harness's sheet is invoked, with at least minSkills of them dead
 * skills: still listed now and listed in at least dead-skill's minSessions sessions over its minDays days. A line's
 * listings are summed over its machines, so a skill counts as listed, and toward the sessions, only
 * when they are all the pack's. One finding per pack, for all its skills; the engine drops their
 * own findings. Each skill is removed through the dead skill's guard, which offers nothing for a
 * plugin's: turning a plugin off also turns off its hooks and commands, which loadsheet does not
 * read, so that is left to the user. At least one skill must be listed as the pack's, whatever
 * minSkills: its line, whose install is the pack's, is what the Report says the pack is from.
 */
export const deadPack = defineRule({
  id: "dead-pack",
  needs: ["listing", "modelUse", "userUse"],
  enough: (sheet, _options, config) => sheet.days >= config.rules["dead-skill"].minDays,
  run: ({ sheets, options, config, unfiltered }) => {
    const { minSessions } = config.rules["dead-skill"];
    const hits = new Map<string, Hit[]>();
    for (const sheet of sheets) {
      // A line is the pack's when one of its installs is: each machine has its own.
      const byPack = new Map<string, Member[]>();
      const add = (pack: string, line: Line, installs: Install[], own: boolean) => {
        const member = {
          line,
          installs,
          own,
          listed: installs.some(({ item }) => item.modelInvocable),
        };
        const members = byPack.get(pack);
        if (members) members.push(member);
        else byPack.set(pack, [member]);
      };
      for (const line of sheet.lines) {
        if (line.ref.kind !== "skill") continue;
        const all = sheet.installs(line.item);
        const first = all[0]?.item.pack;
        if (all.every(({ item }) => item.pack === first)) {
          if (first === undefined) continue;
          let i = 0;
          const own = line.machines.every((machine) => {
            while (i < all.length && all[i]!.machine < machine) i++;
            return all[i]?.machine === machine;
          });
          add(first, line, all, own);
          continue;
        }
        // Mixed sources cannot claim the line's whole listing.
        const installs = new Map<string, Install[]>();
        for (const install of all) {
          const pack = install.item.pack;
          if (pack === undefined) continue;
          const list = installs.get(pack);
          if (list) list.push(install);
          else installs.set(pack, [install]);
        }
        for (const [pack, copies] of installs) add(pack, line, copies, false);
      }
      for (const [pack, members] of byPack) {
        if (members.some(({ line }) => line.use.byModel + line.use.byUser > 0)) continue;
        const listed = members.filter(
          ({ line, own, listed }) => own && listed && line.exposure.sessions >= minSessions,
        );
        if (listed.length < Math.max(1, options.minSkills)) continue;
        let group = hits.get(pack);
        if (!group) {
          group = [];
          hits.set(pack, group);
        }
        group.push({ sheet, members });
      }
    }
    const findings: Finding[] = [];
    for (const [pack, group] of hits) {
      const sessions = (members: Member[]) =>
        Math.max(
          0,
          ...members
            .filter(({ own, listed }) => own && listed)
            .map(({ line }) => line.exposure.sessions),
        );
      const tokens = (members: Member[]) =>
        members.reduce((total, { line, listed }) => total + (listed ? line.tokens.value : 0), 0);
      findings.push({
        id: `dead-pack:${pack}`,
        rule: "dead-pack",
        level: "cut",
        pack,
        where: group.flatMap(({ sheet, members }) =>
          [...new Set(members.flatMap(({ installs }) => installs.map(({ machine }) => machine)))]
            .sort()
            .map((machine) => ({ machine, harness: sheet.harness })),
        ),
        evidence: {
          skills: new Set(group.flatMap(({ members }) => members.map(({ line }) => line.item)))
            .size,
          sessions: group.reduce((total, { members }) => total + sessions(members), 0),
          days: Math.min(...group.map(({ sheet }) => sheet.days)),
          byModel: 0,
          byUser: 0,
        },
        savesTokens: {
          value: Math.max(...group.map(({ members }) => tokens(members))),
          basis: "estimated",
        },
        fixes: uniqueFixes(
          group.flatMap(({ sheet, members }) =>
            members.flatMap(({ line }) => removeFixes(sheet, line, unfiltered, "listed", pack)),
          ),
        ),
      });
    }
    return findings.sort(byWaste);
  },
});
