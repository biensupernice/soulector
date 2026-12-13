import { Db, ObjectId } from "mongodb";

/**
 * A blind comparison of speech models, by ear.
 *
 * Talk has no answer key: there are no published lyrics for what a host says.
 * So the fair test of which model transcribes talk best is a person hearing a
 * line and picking the version that matches it, from versions shown in random
 * order with no hint of which model wrote which. Versions that read the same
 * are shown once, and a pick credits every model that wrote it.
 *
 * Sets are written by the pipeline machine (its bin/eval-blind.mjs) from the
 * models' runs over the test clips; this only serves them and keeps the picks.
 */

export type ComparePick = number | "none" | "unsure";

export type DBCompareItem = {
  _id: ObjectId;
  set: string;
  order: number;
  episodeId: ObjectId;
  episodeName: string;
  start: number;
  end: number;
  options: { text: string; systems: string[] }[];
  pick?: ComparePick;
  pickedAt?: Date;
};

export function compareCollection(db: Db) {
  return db.collection<DBCompareItem>("modelCompareItems");
}

export async function getCompareSet(db: Db, set: string) {
  const items = await compareCollection(db).find({ set }).sort({ order: 1 }).toArray();
  return {
    set,
    items: items.map((i) => ({
      id: i._id.toString(),
      episodeId: i.episodeId.toString(),
      episodeName: i.episodeName,
      start: i.start,
      end: i.end,
      // The model names stay on the server until the item is answered.
      options: i.options.map((o) => ({ text: o.text, systems: i.pick === undefined ? [] : o.systems })),
      pick: i.pick ?? null,
    })),
  };
}

/** How often each model wrote the version picked, of the items it was in. */
export async function compareResults(db: Db, set: string) {
  const items = await compareCollection(db).find({ set, pick: { $exists: true } }).toArray();
  const by = new Map<string, { shown: number; picked: number; only: number }>();
  let none = 0, unsure = 0;
  for (const i of items) {
    if (i.pick === "unsure") { unsure++; continue; }
    if (i.pick === "none") none++;
    for (const [k, o] of i.options.entries()) {
      for (const s of o.systems) {
        const r = by.get(s) ?? { shown: 0, picked: 0, only: 0 };
        r.shown++;
        if (i.pick === k) {
          r.picked++;
          if (o.systems.length === 1) r.only++;
        }
        by.set(s, r);
      }
    }
  }
  return {
    answered: items.length,
    none,
    unsure,
    systems: [...by.entries()]
      .map(([system, r]) => ({ system, ...r }))
      .sort((a, b) => b.picked / (b.shown - 0 || 1) - a.picked / (a.shown || 1)),
  };
}

export async function saveComparePick(db: Db, id: string, pick: ComparePick) {
  if (!ObjectId.isValid(id)) throw new Error("No such item");
  const r = await compareCollection(db).updateOne(
    { _id: new ObjectId(id) },
    { $set: { pick, pickedAt: new Date() } },
  );
  if (!r.matchedCount) throw new Error("No such item");
  return { ok: true };
}
