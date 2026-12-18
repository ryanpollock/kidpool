import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import test from "node:test";
import { registerHooks } from "node:module";
import ts from "typescript";

const prototypeUrl = new URL("../src/Prototype.tsx", import.meta.url);
const repositoryUrl = new URL(
  "../src/lib/supabase/carpool-repository.ts",
  import.meta.url,
);

test("Exchange 4 repository exposes week, check-in, ride request, and driver availability methods", async () => {
  const source = await readFile(repositoryUrl, "utf8");

  assert.match(source, /async listWeeks\(/);
  assert.match(source, /async getCurrentWeek\(/);
  assert.match(source, /async createWeekWithTrips\(/);
  assert.match(source, /async getOrCreateCheckin\(/);
  assert.match(source, /async getCheckinDetails\(/);
  assert.match(source, /async submitCheckin\(/);
  assert.match(source, /async reopenCheckin\(/);
  assert.match(source, /async upsertRideRequest\(/);
  assert.match(source, /async upsertDriverAvailability\(/);
  assert.match(source, /async getDefaultDrivePreferences\(/);
  assert.match(source, /async saveDefaultDrivePreferences\(/);
  assert.match(source, /async applyDefaultDrivePreferences\(/);
  assert.match(source, /async getDefaultRideNeeds\(/);
  assert.match(source, /async saveDefaultRideNeeds\(/);
  assert.match(source, /async applyDefaultRideNeeds\(/);
  assert.match(source, /async getWeekOverview\(/);
  assert.match(source, /from\("weeks"\)/);
  assert.match(source, /from\("trips"\)/);
  assert.match(source, /from\("weekly_checkins"\)/);
  assert.match(source, /from\("ride_requests"\)/);
  assert.match(source, /from\("driver_availability"\)/);
});

test("Exchange 4 repository enforces drive preference and vehicle constraints", async () => {
  const source = await readFile(repositoryUrl, "utf8");

  assert.match(source, /preference === "cannot" \? null : vehicleId/);
  assert.match(source, /DrivePreference/);
  assert.match(source, /needs_ride/);
  assert.match(source, /driver_profile_id/);
});

test("Exchange 4 plan screen is DB-backed with real week, trips, and check-in", async () => {
  const source = await readFile(prototypeUrl, "utf8");

  assert.match(source, /data-testid="plan-screen"/);
  assert.match(source, /data-testid="submit-plan"/);
  assert.match(source, /WeekWithTrips/);
  assert.match(source, /CheckinDetails/);
  assert.match(source, /upsertRideRequest/);
  assert.match(source, /upsertDriverAvailability/);
  assert.match(source, /submitCheckin/);
  assert.match(source, /reopenCheckin/);
  assert.match(source, /rideMap/);
  assert.match(source, /driveMap/);
  assert.match(source, /setDrivePreference/);
  assert.match(source, /preferenceLabel/);
});

test("Exchange 4 plan screen handles no-week and no-children states", async () => {
  const source = await readFile(prototypeUrl, "utf8");

  assert.match(source, /No upcoming week has been created yet/);
  assert.match(source, /Create next week/);
  assert.match(source, /Add your children in your account first/);
  assert.match(source, /data-testid="create-week-plan"/);
});

test("Exchange 4 coordinator screen shows real overview and week creation", async () => {
  const source = await readFile(prototypeUrl, "utf8");

  assert.match(source, /data-testid="coordinator-screen"/);
  assert.match(source, /data-testid="create-week-coord"/);
  assert.match(source, /WeekOverview/);
  assert.match(source, /getWeekOverview/);
  assert.match(source, /household-status-row/);
  assert.match(source, /status-chip status-chip--\$\{h\.status\}/);
  assert.match(source, /status === "submitted"/);
  assert.match(source, /status === "draft"/);
  assert.match(source, /Household responses/);
  assert.match(source, /Trip demand/);
});

test("Exchange 4 creates weeks with default meeting and departure times", async () => {
  const source = await readFile(repositoryUrl, "utf8");

  assert.match(source, /meeting_time: "08:40"/);
  assert.match(source, /departure_time: "08:45"/);
  assert.match(source, /meeting_time: "17:15"/);
  assert.match(source, /departure_time: "17:20"/);
  assert.match(source, /direction: "morning"/);
  assert.match(source, /direction: "afternoon"/);
  assert.match(source, /offset < 5/);
});

test("Next Week advances one calendar week at a time through a two-week closure", async (t) => {
  // The browser resolves extensionless TypeScript imports through Vite.
  // Resolve the repository's one runtime import for this Node unit test.
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "../school-calendar" && context.parentURL === repositoryUrl.href) {
        return nextResolve(new URL("../school-calendar.ts", context.parentURL).href, context);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === repositoryUrl.href) {
        const source = ts.transpileModule(readFileSync(repositoryUrl, "utf8"), {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText;
        return { format: "module", source, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  const { CarpoolRepository } = await import(repositoryUrl.href).finally(() => hook.deregister());
  const weeks = ["2026-12-21", "2026-12-28", "2027-01-04", "2027-01-11"].map((starts_on) => ({
    id: starts_on,
    starts_on,
  }));
  let cutoff;
  const query = {
    select() { return this; },
    eq() { return this; },
    gt(_column, value) { cutoff = value; return this; },
    order() { return Promise.resolve({ data: weeks.filter((week) => week.starts_on > cutoff), error: null }); },
  };
  const repository = new CarpoolRepository({ from: () => query });
  repository.listTripsForWeek = async (id) => id.startsWith("2026") ? [] : [{ id: `${id}-trip` }];
  const published = new Set(["2026-12-21"]); // a legacy, mistakenly published empty week
  repository.publishedVersionExists = async (id) => published.has(id);

  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-18T18:00:00Z") });
  assert.equal((await repository.getNextPlanWeek("group")).week.starts_on, "2026-12-21");
  t.mock.timers.setTime(Date.parse("2026-12-21T18:00:00Z"));
  assert.equal((await repository.getNextPlanWeek("group")).week.starts_on, "2026-12-28");
  t.mock.timers.setTime(Date.parse("2026-12-28T18:00:00Z"));
  assert.equal((await repository.getNextPlanWeek("group")).week.starts_on, "2027-01-04");
  published.add("2027-01-04");
  assert.equal((await repository.getNextPlanWeek("group")).week.starts_on, "2027-01-11");
});
