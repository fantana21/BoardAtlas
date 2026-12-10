import { selectSchNet, type Model, type Origin, type Selection } from "./data";

/** "D[0..3]" → D0 D1 D2 D3 (also counting down); anything else as it is. */
function expand(token: string): string[] {
  const m = /\[(\d+)\.\.(\d+)\]/.exec(token);
  if (!m) return [token];
  const a = +m[1], b = +m[2], out: string[] = [];
  for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? 1 : -1) out.push(token.slice(0, m.index) + i + token.slice(m.index + m[0].length));
  return out;
}

const leafCache = new WeakMap<Model, Map<string, number[]>>();
/** Schematic nets by their name without the sheet path ("/A/B/D0" → "D0"). */
function leaves(model: Model) {
  let map = leafCache.get(model);
  if (!map) {
    map = new Map();
    model.data.schematic.nets.forEach((name, i) => {
      const leaf = name.slice(name.lastIndexOf("/") + 1);
      map!.set(leaf, [...(map!.get(leaf) ?? []), i]);
    });
    leafCache.set(model, map);
  }
  return map;
}

/**
 * The schematic nets a bus label stands for, found by name: "D[0..7]" → D0…D7,
 * "NAME.D[0..7]" → NAME.D0…, "NAME{A B[0..1]}" → NAME.A, NAME.B0, NAME.B1, and a group with an
 * alias ("NAME{ALIAS}") → NAME. and each of the alias's members, "{ALIAS}" → the members; an alias
 * the page does not know, or a bare group name → every net named NAME.… Where one name is used by
 * nets on several sheets (other sheet instances, or both sides of a series resistor), the ones
 * nearest the label's sheet count. A member whose net KiCad named after another label is not found.
 */
export function busNets(model: Model, sheet: number, text: string): number[] {
  const leaf = leaves(model);
  const exact = (names: string[]) => names.flatMap((n) => leaf.get(n) ?? []);
  const under = (name: string) => [...leaf].filter(([l]) => l.startsWith(`${name}.`)).flatMap(([, ids]) => ids);
  let found: number[] = [];
  const group = text.includes("~{") ? null : /^(.*?)\{(.*)\}$/.exec(text);
  if (group) {
    const [, name, inner] = group;
    const aliases = model.data.schematic.busAliases ?? {};
    for (const token of inner.trim().split(/\s+/)) {
      const members = Object.hasOwn(aliases, token) ? aliases[token] : [token]; // an alias stands for its members
      const hit = exact(members.flatMap(expand).map((m) => (name ? `${name}.${m}` : m)));
      found.push(...(hit.length ? hit : name ? under(name) : []));
    }
    if (!found.length && name) found = exact(expand(name)); // "NAME.X[1..2]{ALIAS}"
  } else {
    found = text.includes("[") ? exact(expand(text)) : under(text);
    if (!found.length) found = exact([text]);
  }
  const nets = model.data.schematic.nets, here = model.data.schematic.sheets[sheet].path.split("/").filter(Boolean);
  // how many sheet levels a net's path shares with the label's sheet
  const near = (n: number) => {
    const p = nets[n].split("/").slice(1, -1);
    let i = 0;
    while (i < p.length && i < here.length && p[i] === here[i]) i++;
    return i;
  };
  const byName = new Map<string, number[]>();
  for (const n of new Set(found)) {
    const name = nets[n].slice(nets[n].lastIndexOf("/") + 1);
    byName.set(name, [...(byName.get(name) ?? []), n]);
  }
  return [...byName.values()].flatMap((ids) => {
    const best = Math.max(...ids.map(near));
    return ids.filter((n) => near(n) === best);
  });
}

/** Several schematic nets at once (a bus), with the board nets they are on. */
export function selectSchNets(model: Model, schNets: number[], origin: Origin): Selection {
  const sel = selectSchNet(model, schNets[0], origin); // a fresh selection (and sequence number) to extend
  const sch = new Set(sel.schNets), board = new Set(sel.boardNets);
  for (const n of schNets.slice(1)) {
    sch.add(n);
    const b = model.data.netMap.schToBoard[n];
    if (b >= 0) {
      board.add(b);
      for (const m of model.data.netMap.boardToSch[b] ?? []) sch.add(m);
    }
  }
  return { ...sel, schNets: [...sch], boardNets: [...board] };
}
