import { expect, test } from "bun:test";
import { crewOf } from "../src/catalog/service";

test("crew lists creators, then directors and writers, one entry a person", () => {
  const crew = crewOf(
    {
      cast: [],
      crew: [
        { id: 3, name: "Writer Only", job: "Screenplay", profile_path: null },
        { id: 2, name: "Both", job: "Writer", profile_path: "/b.jpg" },
        { id: 2, name: "Both", job: "Director", profile_path: "/b.jpg" },
        { id: 9, name: "Grip", job: "Key Grip" },
      ],
    },
    [{ id: 1, name: "Maker", profile_path: "/m.jpg" }],
  );
  expect(crew.map((c) => [c.id, c.character])).toEqual([
    [1, "Creator"],
    [2, "Director, Writer"],
    [3, "Screenplay"],
  ]);
  expect(crew[0]?.profileUrl).toContain("/m.jpg");
  expect(crew[2]?.profileUrl).toBeNull();
});

test("no credits, no crew", () => {
  expect(crewOf(undefined)).toEqual([]);
});
