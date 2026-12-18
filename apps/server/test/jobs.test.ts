import { expect, test } from "bun:test";
import { againAfter, Jobs } from "../src/jobs";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("wakes asked for before a woken run starts are that one run, at the soonest time asked", async () => {
  const jobs = new Jobs();
  let runs = 0;
  jobs.register("crawl", async () => void runs++);
  jobs.wake("crawl", 40);
  jobs.wake("crawl", 80);
  jobs.wake("crawl", 5);
  await sleep(25);
  expect(runs).toBe(1);
  await sleep(90);
  expect(runs).toBe(1);
  jobs.stop();
});

test("a woken run whose result asks for `again` is woken again, until one doesn't", async () => {
  const jobs = new Jobs({ wakeAgain: true });
  let runs = 0;
  jobs.register("crawl", async () => (++runs < 3 ? { again: 5 } : { left: 0 }));
  jobs.wake("crawl");
  await sleep(120);
  expect(runs).toBe(3);
  jobs.stop();
});

test("without wakeAgain (on Workers the WokenJobs object does it), `again` is only reported", async () => {
  const jobs = new Jobs();
  let runs = 0;
  jobs.register("crawl", async () => (runs++, { again: 5 }));
  await jobs.run("crawl");
  await sleep(30);
  expect(runs).toBe(1);
  expect(againAfter(jobs.lastResult("crawl"))).toBe(5);
  expect(againAfter({ again: "soon" })).toBeUndefined();
});
