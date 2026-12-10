import { describe, expect, it } from "vitest";
import { AyahIndex } from "../src/lib/ayah-follower";

const first = [3, 32, 13, 25, 32, 1, 24, 34, 27, 32, 1, 11, 31, 7, 25, 34, 26, 32, 1, 11, 31, 7, 35, 25];
const second = [12, 31, 14, 32, 20, 33, 21, 36, 6, 31, 23, 29, 2, 25];
const third = [26, 31, 14, 32, 4, 33, 9, 36, 3, 31, 23, 29, 2, 7];
function ayah(surah: number, ayah: number, units: number[]) {
  return {surah, ayah, units, words: units.map((_, i) => Math.floor(i / 6))};
}
describe("ayah following", () => {
  const index = new AyahIndex([ayah(1, 1, first), ayah(1, 2, second), ayah(114, 1, third)]);
  it("acquires a verse from a mid-ayah excerpt and keeps its reference word number", () => {
    expect(index.match(first.slice(5))).toEqual({surah:1, ayah:1, word:4});
  });
  it("follows normal progression and jumps to a different surah on clear evidence", () => {
    const firstPlace = index.match(first);
    const next = index.match([...first, ...second.slice(0, 8)], firstPlace);
    expect(next?.ayah).toBe(2);
    expect(index.match(third, next)?.surah).toBe(114);
  });
  it("holds its place when repeated words give no unique match", () => {
    const repeated = new AyahIndex([ayah(1,1,first),ayah(2,1,first)]);
    expect(repeated.match(first)).toBeUndefined();
    expect(index.match(first.slice(0,5))).toBeUndefined();
  });
  it("prefers a unique whole ayah over the same phrase inside a longer verse", () => {
    const shared = new AyahIndex([ayah(1,1,first),ayah(27,30,[10,12,14,...first])]);
    expect(shared.match(first)?.surah).toBe(1);
    expect(shared.match([10,12,14,...first])?.surah).toBe(27);
  });
  it("can follow a length variation without changing the text to what was heard", () => {
    expect(index.match(first.map(id => id === 34 ? 31 : id))?.ayah).toBe(1);
  });
});
