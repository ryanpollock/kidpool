import { Component, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Session } from "@supabase/supabase-js";
import * as Sentry from "@sentry/react";
import {
  AvatarIcon,
  BackpackIcon,
  BellIcon,
  CalendarIcon,
  ChatBubbleIcon,
  CheckCircledIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  Cross2Icon,
  DashboardIcon,
  ExclamationTriangleIcon,
  GroupIcon,
  HomeIcon,
  LockClosedIcon,
  MobileIcon,
  MoonIcon,
  PersonIcon,
  QuestionMarkCircledIcon,
  ReloadIcon,
  Share2Icon,
  SunIcon,
} from "@radix-ui/react-icons";
import { KeyboardInput, MobileScroll, BottomSheet, useScreenPortal } from "./mobile";
import { ChatInboxScreen, ChatThreadScreen } from "./ChatScreens";
import {
  CarpoolRepository,
  getSupabaseClient,
  resolveDriverVehicle,
  type CheckinDetails,
  type DeclinedDriveAlert,
  type DriveStatusEntry,
  type HouseholdSetup,
  type MyDriverAssignment,
  type ScheduleRosterEntry,
  type ScheduleVersionWithRosters,
  type Tables,
  type UncoveredChildAlert,
  type WeekOverview,
  type WeekWithTrips,
} from "./lib/supabase";
import type { AssignmentStatus, DefaultDrivePref, DefaultRideNeed, DrivePreference, ReassignmentRequestRow } from "./lib/supabase/database.types";
import { getNoSchoolReason, todayInTimezone, dateInTimezone, isNoSchoolDay, isWithinStatusWindow } from "./lib/school-calendar";

type AppTab = "home" | "plan" | "week" | "chat" | "coordinate";

// Staging detection: the Supabase URL is baked at build time. On staging
// builds it contains the staging project ref; on production it doesn't.
const isStaging = (import.meta.env.VITE_SUPABASE_URL ?? "").includes("jfyjgmhqnlbdcafoarrg");

const DEMO_ACCOUNTS = [
  { name: "Chen", email: "chen@seed.kidpool", password: "SeedPass123!" },
  { name: "Garcia", email: "garcia@seed.kidpool", password: "SeedPass123!" },
  { name: "Johnson", email: "johnson@seed.kidpool", password: "SeedPass123!" },
  { name: "Patel", email: "patel@seed.kidpool", password: "SeedPass123!" },
  { name: "Williams", email: "williams@seed.kidpool", password: "SeedPass123!" },
  { name: "OBrien", email: "obrien@seed.kidpool", password: "SeedPass123!" },
  { name: "Anderson", email: "anderson@seed.kidpool", password: "SeedPass123!" },
  { name: "Thompson", email: "thompson@seed.kidpool", password: "SeedPass123!" },
  { name: "Martinez", email: "martinez@seed.kidpool", password: "SeedPass123!" },
  { name: "Lee", email: "lee@seed.kidpool", password: "SeedPass123!" },
];

function CarIcon({ width = 18, height = 18 }: { width?: number | string; height?: number | string }) {
  return (
    <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 17h14M3 17l1.5-6.5a2 2 0 0 1 2-1.5h11a2 2 0 0 1 2 1.5L21 17M7 17v2M17 17v2M5 13h14" />
      <circle cx="7.5" cy="17" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="16.5" cy="17" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

function AppHeader({ avatarUrl, onAccount }: { avatarUrl: string | null; onAccount: () => void }) {
  return (
    <header className="app-header">
      <div className="brand-lockup">
        <span className="brand-mark"><CarIcon width="18" height="18" /></span>
        <span>
          <strong>Carpool Crew</strong>
          <small>Presidio Middle School</small>
        </span>
      </div>
      <button className="avatar-button" aria-label="Open household profile" onClick={onAccount}>
        {avatarUrl ? <img src={avatarUrl} alt="" /> : <AvatarIcon width="19" height="19" />}
      </button>
    </header>
  );
}

type IdentityState = {
  profile: Tables<"profiles">;
  group: Tables<"groups">;
  membership: Tables<"memberships"> | null;
};

function readableError(error: unknown) {
  const message = error instanceof Error ? error.message : "Something went wrong.";
  if (/invalid or expired/i.test(message)) return "That household code is invalid or expired.";
  if (/already belongs/i.test(message)) return "This Google account already belongs to a household.";
  if (/network|fetch/i.test(message)) return "We couldn't reach the carpool service. Check your connection and try again.";
  if (/can no longer be responded to/i.test(message)) return "Another parent has already taken over this drive.";
  if (/not declined/i.test(message)) return "This drive has already been re-accepted or taken over — your child is covered.";
  if (/jwt.*future|issued at.*future/i.test(message)) return "Your session needs to refresh. Tap \"Refresh\" below.";
  return message;
}

function oauthErrorFromLocation() {
  const search = new URLSearchParams(window.location.search);
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  return search.get("error_description") ?? hash.get("error_description");
}

// The Badging API renders the app icon badge on iOS home-screen web apps
// and desktop Chrome (no-op on Android and in-browser). Typed locally —
// TS DOM lib coverage for these is version-dependent.
type BadgeCapableNavigator = Navigator & {
  setAppBadge?: (content?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

function syncAppIconBadge(unreadTotal: number): void {
  const nav = navigator as BadgeCapableNavigator;
  try {
    if (unreadTotal > 0) nav.setAppBadge?.(unreadTotal);
    else nav.clearAppBadge?.();
  } catch {
    // Badge API unsupported or denied — the in-app badge still works.
  }
}

// Chat deep link: push notifications carry `/#thread=<id>` (the sw.js
// notificationclick handler navigates there). Keep the captured thread id
// across user-initiated reloads while identity is still loading.
const CHAT_DEEP_LINK_KEY = "chat_deep_link_thread";

function consumeChatDeepLink(): string | null {
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const fromHash = hash.get("thread");
  if (fromHash) {
    try { sessionStorage.setItem(CHAT_DEEP_LINK_KEY, fromHash); } catch { /* storage unavailable */ }
  }
  try {
    return fromHash ?? sessionStorage.getItem(CHAT_DEEP_LINK_KEY);
  } catch {
    return fromHash;
  }
}

type AppErrorBoundaryProps = { children: React.ReactNode };
type AppErrorBoundaryState = { error: Error | null };

class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: { componentStack?: string | null }): void {
    Sentry.captureException(error, {
      extra: { componentStack: errorInfo.componentStack ?? undefined },
    });
  }

  render() {
    if (this.state.error) {
      return (
        <div className="error-boundary" data-testid="error-boundary" role="alert">
          <span className="error-boundary-mark"><ExclamationTriangleIcon width="28" height="28" /></span>
          <h1>Something went wrong.</h1>
          <p className="helper-copy">We hit an unexpected error while loading the carpool.</p>
          <button
            className="primary-button"
            onClick={() => this.setState({ error: null })}
          >
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function AuthLoadingScreen() {
  return (
    <div className="auth-screen auth-loading-screen" data-testid="auth-loading">
      <span className="auth-mark"><PersonIcon width="25" height="25" /></span>
      <ReloadIcon className="auth-spinner" width="22" height="22" />
      <strong>Opening Carpool Crew…</strong>
      <small>Checking your secure session</small>
    </div>
  );
}

function SignInScreen({
  error,
  working,
  onSignIn,
}: {
  error: string | null;
  working: boolean;
  onSignIn: () => void;
}) {
  return (
    <div className="auth-screen sign-in-screen" data-testid="sign-in-screen">
      <div className="auth-brand">
<span className="auth-mark"><CarIcon width="22" height="22" /></span>
        <span>
          <strong>Carpool Crew</strong>
          <small>Clarendon families · Presidio Middle School</small>
        </span>
      </div>

      <div className="sign-in-copy">
        <span className="eyebrow">A simpler school week</span>
        <h1>Know who's driving—and who's riding.</h1>
        <p>
          Coordinate rides between Midtown Terrace and Presidio with the families
          you already know.
        </p>
      </div>

      <div className="trust-list" aria-label="How the carpool works">
        <span><CheckCircledIcon /> Parents and children are named clearly</span>
        <span><CheckCircledIcon /> Drivers confirm before the schedule is final</span>
        <span><CheckCircledIcon /> Carpool details stay behind sign-in</span>
      </div>

      {error ? <div className="auth-error" role="alert">{error}</div> : null}

      <button
        className="google-button"
        data-testid="google-sign-in"
        disabled={working}
        onClick={onSignIn}
      >
        <span className="google-g" aria-hidden="true">G</span>
        {working ? "Opening Google…" : "Continue with Google"}
      </button>
      <small className="auth-footnote">
        Use the Google account you want associated with your family's driving schedule.
      </small>

      {isStaging ? (
        <div className="demo-accounts-panel" data-testid="demo-accounts">
          <p className="demo-accounts-label">Demo accounts (staging only)</p>
          <div className="demo-accounts-grid">
            {DEMO_ACCOUNTS.map((acct) => (
              <a
                key={acct.email}
                className="demo-account-chip"
                href={`/?testAuth=${acct.email}|${acct.password}`}
              >
                {acct.name}
              </a>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function OnboardingScreen({
  identity,
  repository,
  onComplete,
  onSignOut,
}: {
  identity: IdentityState;
  repository: CarpoolRepository;
  onComplete: () => Promise<void>;
  onSignOut: () => void;
}) {
  const [fullName, setFullName] = useState(identity.profile.full_name);
  const [phone, setPhone] = useState(identity.profile.phone ?? "");
  const [mode, setMode] = useState<"choose" | "create" | "join">("choose");
  const [householdName, setHouseholdName] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [createdCode, setCreatedCode] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [existingNames, setExistingNames] = useState<string[]>([]);
  const [nameWarning, setNameWarning] = useState<string | null>(null);

  const [step, setStep] = useState<"household" | "children" | "vehicle" | "standard_week">("household");

  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [onboardingChildren, setOnboardingChildren] = useState<Tables<"children">[]>([]);
  const [childFirst, setChildFirst] = useState("");
  const [childLast, setChildLast] = useState("");
  const [childWorking, setChildWorking] = useState(false);
  const [childError, setChildError] = useState<string | null>(null);

  const [vehicleLabel, setVehicleLabel] = useState("");
  const [vehicleCapacity, setVehicleCapacity] = useState("4");
  const [vehicleNotes, setVehicleNotes] = useState("");
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [vehicleWorking, setVehicleWorking] = useState(false);
  const [vehicleError, setVehicleError] = useState<string | null>(null);

  const [driveDefaults, setDriveDefaults] = useState<DefaultDrivePref[]>(emptyDriveDefaults());
  const [rideNeeds, setRideNeeds] = useState<DefaultRideNeed[]>([]);
  const [standardWeekSaving, setStandardWeekSaving] = useState(false);
  const [standardWeekError, setStandardWeekError] = useState<string | null>(null);

  const saveProfile = async () => {
    const normalizedName = fullName.trim().replace(/\s+/g, " ");
    if (normalizedName.split(" ").filter(Boolean).length < 2) {
      throw new Error("Please enter the full name other parents should see.");
    }
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 7) {
      throw new Error("Enter a phone number so other parents can reach you.");
    }
    await repository.updateCurrentProfile({ fullName: normalizedName, phone });
  };

  const createHousehold = async () => {
    setWorking(true);
    setError(null);
    try {
      await saveProfile();
      if (!householdName.trim()) throw new Error("Enter a household name.");
      const created = await repository.createHousehold(identity.group.id, householdName);
      setHouseholdId(created.household_id);
      setCreatedCode(created.join_code);
    } catch (nextError) {
      setError(readableError(nextError));
    } finally {
      setWorking(false);
    }
  };

  const joinHousehold = async () => {
    setWorking(true);
    setError(null);
    try {
      await saveProfile();
      if (!joinCode.trim()) throw new Error("Enter the household code.");
      const joinedHouseholdId = await repository.joinHousehold(identity.group.id, joinCode) as unknown as string;
      setHouseholdId(joinedHouseholdId);

      const setup = await repository.getHouseholdSetup(joinedHouseholdId);
      if (setup?.children.length) setOnboardingChildren(setup.children);

      if (setup?.vehicles.length) {
        const v = setup.vehicles[0];
        setVehicleId(v.id);
        setVehicleLabel(v.label);
        setVehicleCapacity(String(v.child_passenger_capacity));
        setVehicleNotes(v.notes ?? "");
      }

      const existingNeeds = await repository.getDefaultRideNeeds(joinedHouseholdId);
      if (existingNeeds.length) setRideNeeds(existingNeeds);

      setStep("children");
    } catch (nextError) {
      setError(readableError(nextError));
    } finally {
      setWorking(false);
    }
  };

  const checkNameMatch = (typed: string) => {
    if (!typed.trim() || existingNames.length === 0) {
      setNameWarning(null);
      return;
    }
    const typedLower = typed.trim().toLowerCase();
    for (const existing of existingNames) {
      const existingLower = existing.trim().toLowerCase();
      const firstWordTyped = typedLower.split(/\s+/)[0];
      const firstWordExisting = existingLower.split(/\s+/)[0];
      if (
        firstWordTyped === firstWordExisting ||
        typedLower.includes(existingLower) ||
        existingLower.includes(typedLower)
      ) {
        setNameWarning(
          `A household called "${existing}" already exists. If that's yours, ask them for your join code instead.`,
        );
        return;
      }
    }
    setNameWarning(null);
  };

  const onHouseholdNameChange = (value: string) => {
    setHouseholdName(value);
    checkNameMatch(value);
  };

  const addChildInOnboarding = async () => {
    if (!householdId) return;
    setChildWorking(true);
    setChildError(null);
    try {
      const child = await repository.addChild(householdId, identity.group.id, childFirst, childLast);
      setOnboardingChildren((prev) => [...prev, child]);
      setChildFirst("");
      setChildLast("");
    } catch (nextError) {
      setChildError(readableError(nextError));
    } finally {
      setChildWorking(false);
    }
  };

  const addVehicleInOnboarding = async () => {
    if (!householdId) return;
    const capacity = Number(vehicleCapacity);
    if (!vehicleLabel.trim()) {
      setVehicleError("Enter a vehicle label.");
      return;
    }
    if (!Number.isFinite(capacity) || capacity < 1 || capacity > 12) {
      setVehicleError("Passenger seats must be between 1 and 12.");
      return;
    }
    setVehicleWorking(true);
    setVehicleError(null);
    try {
      const vehicle = await repository.addVehicle(householdId, identity.group.id, {
        label: vehicleLabel,
        childPassengerCapacity: capacity,
        notes: vehicleNotes || undefined,
      }, identity.profile.id);
      setVehicleId(vehicle.id);
    } catch (nextError) {
      setVehicleError(readableError(nextError));
    } finally {
      setVehicleWorking(false);
    }
  };

  const saveStandardWeek = async () => {
    if (!householdId) return;
    setStandardWeekSaving(true);
    setStandardWeekError(null);
    try {
      // Only save household ride needs if they don't already exist
      // (prevents a joining co-parent from overwriting the creator's defaults)
      if (onboardingChildren.length > 0) {
        const existing = await repository.getDefaultRideNeeds(householdId);
        if (existing.length === 0) {
          await repository.saveDefaultRideNeeds(householdId, rideNeeds);
        }
      }
      await repository.saveDefaultDrivePreferences(driveDefaults);
      await onComplete();
    } catch (nextError) {
      setStandardWeekError(readableError(nextError));
    } finally {
      setStandardWeekSaving(false);
    }
  };

  if (createdCode && step === "household") {
    return (
      <div className="screen-content onboarding-screen onboarding-success" data-testid="household-created">
        <span className="success-orb"><CheckCircledIcon width="30" height="30" /></span>
        <span className="eyebrow">Household created</span>
        <h1>Your family is connected.</h1>
        <p>Share this code with another parent in your household. They'll sign in with their own Google account, then enter it once.</p>
        <div className="join-code-card">
          <small>Household join code</small>
          <strong>{createdCode}</strong>
        </div>
        <p className="onboarding-note">You can find this code again from your household profile.</p>
        <button className="primary-button" onClick={() => setStep("children")}>
          Continue <ChevronRightIcon />
        </button>
        <button className="onboarding-signout" onClick={onSignOut}>
          Sign out
        </button>
      </div>
    );
  }

  if (step === "children") {
    return (
      <div className="screen-content onboarding-screen" data-testid="onboarding-children">
        <header className="page-title">
          <span className="eyebrow">Children</span>
          <h1>Who needs rides?</h1>
          <p>Add the children in your household who'll be carpooling.</p>
        </header>

        {onboardingChildren.length > 0 ? (
          <ul className="household-list">
            {onboardingChildren.map((child) => (
              <li key={child.id} className="household-list-row">
                <span><strong>{child.first_name} {child.last_name}</strong></span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="helper-copy">No children added yet.</p>
        )}

        <div className="household-form" data-testid="add-child-form">
          <div className="household-name-row">
            <label className="auth-field">
              <span>First name</span>
              <KeyboardInput
                value={childFirst}
                onChange={(event) => setChildFirst(event.target.value)}
                placeholder="First name"
                autoComplete="off"
              />
            </label>
            <label className="auth-field">
              <span>Last name</span>
              <KeyboardInput
                value={childLast}
                onChange={(event) => setChildLast(event.target.value)}
                placeholder="Last name"
                autoComplete="off"
              />
            </label>
          </div>
          {childError ? <div className="auth-error" role="alert">{childError}</div> : null}
          <button
            className="primary-button"
            disabled={childWorking || (!childFirst.trim() && !childLast.trim())}
            onClick={() => void addChildInOnboarding()}
          >
            {childWorking ? "Adding…" : "Add child"}
          </button>
        </div>

        <button
          className="primary-button"
          onClick={() => setStep("vehicle")}
        >
          {onboardingChildren.length > 0 ? "Continue" : "Skip — no children yet"} <ChevronRightIcon />
        </button>
        <button className="onboarding-signout" onClick={onSignOut}>
          Sign out
        </button>
      </div>
    );
  }

  if (step === "vehicle") {
    return (
      <div className="screen-content onboarding-screen" data-testid="onboarding-vehicle">
        <header className="page-title">
          <span className="eyebrow">Vehicle</span>
          <h1>Can you drive?</h1>
          <p>Add a vehicle if you plan to drive. You can skip this and add one later.</p>
        </header>

        {vehicleId ? (
          <div className="success-banner">
            <CheckCircledIcon width="24" height="24" />
            <span>
              <strong>{vehicleLabel}</strong>
              <small>{vehicleCapacity} passenger seats</small>
            </span>
          </div>
        ) : (
          <div className="household-form" data-testid="vehicle-form">
            <label className="auth-field">
              <span>Vehicle label</span>
              <KeyboardInput
                value={vehicleLabel}
                onChange={(event) => setVehicleLabel(event.target.value)}
                placeholder="For example, Blue Subaru"
                autoComplete="off"
              />
            </label>
            <label className="auth-field">
              <span>Passenger seats</span>
              <KeyboardInput
                value={vehicleCapacity}
                onChange={(event) => setVehicleCapacity(event.target.value.replace(/[^0-9]/g, ""))}
                inputMode="numeric"
                placeholder="1 to 12"
                autoComplete="off"
              />
              <small>Total child-passenger capacity. Includes your own children when riding.</small>
            </label>
            <label className="auth-field">
              <span>Notes (optional)</span>
              <KeyboardInput
                value={vehicleNotes}
                onChange={(event) => setVehicleNotes(event.target.value)}
                placeholder="Anything drivers need to know"
                autoComplete="off"
              />
            </label>
            {vehicleError ? <div className="auth-error" role="alert">{vehicleError}</div> : null}
            <button
              className="primary-button"
              disabled={vehicleWorking}
              onClick={() => void addVehicleInOnboarding()}
            >
              {vehicleWorking ? "Adding…" : "Add vehicle"}
            </button>
          </div>
        )}

        <button
          className="primary-button"
          onClick={() => setStep("standard_week")}
        >
          {vehicleId ? "Continue" : "Skip — no vehicle yet"} <ChevronRightIcon />
        </button>
        <button className="onboarding-signout" onClick={onSignOut}>
          Sign out
        </button>
      </div>
    );
  }

  if (step === "standard_week") {
    const hasVehicle = vehicleId !== null;
    return (
      <div className="screen-content onboarding-screen" data-testid="standard-week-step">
        <header className="page-title">
          <span className="eyebrow">Standard week</span>
          <h1>Your typical week</h1>
          <p>Set your family's defaults for a normal school week. New weeks start with these — you can still adjust any week before submitting.</p>
        </header>
        <p className="standard-week-intro">Morning pickup is 8:40 AM from Midtown Terrace. Afternoon pickups are 4:20 PM and 5:15 PM from Presidio (Wednesdays have early dismissal at 2:10 PM) — pick a time, or choose "Either" if both work.</p>

        {onboardingChildren.length > 0 ? (
          <div className="standard-week-subsection">
            <h3 className="standard-week-label">Rides for</h3>
            <p className="standard-week-caption">Which days does your child need a ride? Tap to toggle each trip.</p>
            <RideNeedsGrid
              children={onboardingChildren}
              needs={rideNeeds}
              onChange={setRideNeeds}
              disabled={standardWeekSaving}
            />
          </div>
        ) : null}

        <div className="standard-week-subsection">
          <h3 className="standard-week-label">Your driving</h3>
          <p className="standard-week-caption">Tell us when you're available to drive.</p>
          <DrivePreferenceGrid
            preferences={driveDefaults}
            onChange={setDriveDefaults}
            hasVehicle={hasVehicle}
            disabled={standardWeekSaving}
          />
          {!hasVehicle ? (
            <p className="helper-copy">Add a vehicle in your account to unlock driving.</p>
          ) : null}
        </div>

        {standardWeekError ? <div className="auth-error" role="alert">{standardWeekError}</div> : null}

        <button
          className="primary-button"
          disabled={standardWeekSaving}
          onClick={() => void saveStandardWeek()}
        >
          {standardWeekSaving ? "Saving…" : "Save and continue"}
        </button>
        <button
          className="text-button"
          disabled={standardWeekSaving}
          onClick={() => void onComplete()}
        >
          Skip for now
        </button>
        <button className="onboarding-signout" onClick={onSignOut}>
          Sign out
        </button>
      </div>
    );
  }

  return (
    <div className="screen-content onboarding-screen" data-testid="onboarding-screen">
      <header className="page-title">
        <span className="eyebrow">First-time setup</span>
        <h1>Let's connect your family.</h1>
        <p>{identity.group.name}</p>
      </header>

      <label className="auth-field">
        <span>Your full name</span>
        <KeyboardInput
          value={fullName}
          onChange={(event) => setFullName(event.target.value)}
          autoComplete="name"
          placeholder="First and last name"
        />
        <small>This is how other parents will see you on driving schedules.</small>
      </label>

      <label className="auth-field">
        <span>Your phone number</span>
        <KeyboardInput
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
          autoComplete="tel"
          inputMode="tel"
          placeholder="(415) 555-0100"
        />
        <small>Shared with other parents in the carpool directory.</small>
      </label>

      {mode === "choose" ? (
        <div className="onboarding-choice">
          <p>Are you setting up your household, or joining one another parent already created?</p>
          <button className="choice-card" onClick={async () => {
            try {
              const names = await repository.listGroupHouseholdNames(identity.group.id);
              setExistingNames(names);
            } catch { /* silent — worst case, no warning shows */ }
            setMode("create");
          }}>
            <span><HomeIcon /></span>
            <span><strong>Create my household</strong><small>I'm the first parent from my family</small></span>
            <ChevronRightIcon />
          </button>
          <button className="choice-card" onClick={() => setMode("join")}>
            <span><GroupIcon /></span>
            <span><strong>Join my household</strong><small>I received a code from another parent</small></span>
            <ChevronRightIcon />
          </button>
          <p>Not sure which to choose? If your spouse already signed up, ask them for your household code. If you're the first in your family, create a new household and share the code with them.</p>
        </div>
      ) : null}

      {mode === "create" ? (
        <div className="onboarding-action">
          <button className="back-link" onClick={() => { setMode("choose"); setNameWarning(null); }}>← Back</button>
          <label className="auth-field">
            <span>Household name</span>
            <KeyboardInput
              value={householdName}
              onChange={(event) => onHouseholdNameChange(event.target.value)}
              placeholder="For example, Pollock family"
              autoComplete="off"
            />
          </label>
          {nameWarning ? <div className="name-warning" role="note">{nameWarning}</div> : null}
          {error ? <div className="auth-error" role="alert">{error}</div> : null}
          <button className="primary-button" disabled={working} onClick={() => void createHousehold()}>
            {working ? "Creating household…" : "Create household"}
          </button>
        </div>
      ) : null}

      {mode === "join" ? (
        <div className="onboarding-action">
          <button className="back-link" onClick={() => setMode("choose")}>← Back</button>
          <label className="auth-field">
            <span>Household code</span>
            <KeyboardInput
              className="join-code-input"
              value={joinCode}
              onChange={(event) => setJoinCode(event.target.value.toUpperCase())}
              placeholder="Enter 10-character code"
              autoCapitalize="characters"
              autoComplete="off"
            />
          </label>
          {error ? <div className="auth-error" role="alert">{error}</div> : null}
          <button className="primary-button" disabled={working} onClick={() => void joinHousehold()}>
            {working ? "Joining household…" : "Join household"}
          </button>
        </div>
      ) : null}
      <button className="onboarding-signout" onClick={onSignOut}>
        Sign out and use a different Google account
      </button>
    </div>
  );
}

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_FULL_LABELS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatTripDate(serviceDate: string) {
  const date = new Date(serviceDate + "T00:00:00");
  const weekday = WEEKDAY_LABELS[date.getDay()];
  const weekdayFull = WEEKDAY_FULL_LABELS[date.getDay()];
  const month = MONTH_LABELS[date.getMonth()];
  const day = date.getDate();
  return { weekday, weekdayFull, short: `${month} ${day}`, full: `${weekday}, ${month} ${day}` };
}

function formatMeetingTime(meetingTime: string): string {
  const [h, m] = meetingTime.split(":");
  const hour = parseInt(h, 10);
  const ampm = hour >= 12 ? "PM" : "AM";
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${m} ${ampm}`;
}

function weekLabel(startsOn: string): string {
  const start = formatTripDate(startsOn);
  const endDate = new Date(startsOn + "T00:00:00");
  endDate.setDate(endDate.getDate() + 4);
  const end = formatTripDate(dateInTimezone(endDate));
  return `Week of ${start.short} – ${end.short}`;
}

// Time-aware display order: morning before afternoon, then chronological
// by meeting_time — ad hoc custom drives at arbitrary times slot in
// between the standard trips instead of clumping at the end.
function tripDisplayTime(trip: { direction: string; meeting_time: string }): number {
  return trip.direction === "morning" ? 0 : 1;
}

function tripSlotSort(a: Tables<"trips">, b: Tables<"trips">): number {
  if (a.direction !== b.direction) return tripDisplayTime(a) - tripDisplayTime(b);
  return a.meeting_time.localeCompare(b.meeting_time);
}

function tripLabel(trip: Tables<"trips">): string {
  const dateInfo = formatTripDate(trip.service_date);
  const period = trip.direction === "morning" ? "Morning" : `Afternoon · ${formatMeetingTime(trip.meeting_time)}`;
  return `${dateInfo.full} · ${period}`;
}

function samePublishedWeek(a: WeekWithTrips | null, b: WeekWithTrips | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function countDeclinedRosters(schedule: ScheduleVersionWithRosters): number {
  let count = 0;
  for (const rosters of schedule.rostersByTrip.values()) {
    count += rosters.filter(
      (r) => r.driverAssignment.status === "declined",
    ).length;
  }
  return count;
}

function countTentativeAssignments(schedule: ScheduleVersionWithRosters): number {
  let count = 0;
  for (const rosters of schedule.rostersByTrip.values()) {
    count += rosters.filter((r) => r.driverAssignment.status === "tentative").length;
  }
  return count;
}

function countUncoveredTrips(schedule: ScheduleVersionWithRosters): number {
  let count = 0;
  for (const trip of schedule.trips) {
    const rosters = schedule.rostersByTrip.get(trip.id) ?? [];
    const active = rosters.filter(
      (r) => r.driverAssignment.status !== "declined" && r.driverAssignment.status !== "released" && r.driverAssignment.status !== "expired",
    );
    const uncovered = schedule.uncoveredRidersByTrip.get(trip.id) ?? [];
    if (active.length === 0 || uncovered.length > 0) count++;
  }
  return count;
}

function findDriveDetail(
  schedule: ScheduleVersionWithRosters,
  assignmentId: string,
): { entry: ScheduleRosterEntry; trip: Tables<"trips">; serviceDate: string } | null {
  for (const trip of schedule.trips) {
    const rosters = schedule.rostersByTrip.get(trip.id);
    if (!rosters) continue;
    const entry = rosters.find((r) => r.driverAssignment.id === assignmentId);
    if (entry) {
      return { entry, trip, serviceDate: trip.service_date };
    }
  }
  return null;
}

function preferenceLabel(pref: DrivePreference): string {
  if (pref === "prefer") return "Prefer to drive";
  if (pref === "can") return "Can if needed";
  return "Unavailable";
}

function nextMonday(): string {
  const todayStr = todayInTimezone();
  const today = new Date(todayStr + "T00:00:00");
  const day = today.getDay();
  const daysUntilMonday = day === 0 ? 1 : 8 - day;
  const monday = new Date(today);
  monday.setDate(today.getDate() + daysUntilMonday);
  return dateInTimezone(monday);
}

const TEMPLATE_DAYS = [1, 2, 3, 4, 5];
const MORNING_LABEL = "8:40 AM";
const PM_EARLY_LABEL = "4:20 PM";
const PM_LATE_LABEL = "5:15 PM";

const AFTERNOON_SLOTS = ["pm_early", "pm_late"] as const;
const ALL_SLOTS = ["am", "pm_early", "pm_late"] as const;

function inferSlotFromPref(p: { direction: string; slot?: string }): string {
  if (p.slot === "am" || p.slot === "pm_early" || p.slot === "pm_late") return p.slot;
  return p.direction === "morning" ? "am" : "pm_late";
}

function emptyDriveDefaults(): DefaultDrivePref[] {
  return TEMPLATE_DAYS.flatMap((day) =>
    ALL_SLOTS.map((slot) => ({
      day,
      direction: (slot === "am" ? "morning" : "afternoon") as "morning" | "afternoon",
      slot,
      preference: "cannot" as const,
    })),
  );
}

function DrivePreferenceGrid({
  preferences,
  onChange,
  hasVehicle,
  disabled,
}: {
  preferences: DefaultDrivePref[];
  onChange: (next: DefaultDrivePref[]) => void;
  hasVehicle: boolean;
  disabled: boolean;
}) {
  const update = (day: number, slot: "am" | "pm_early" | "pm_late", pref: DrivePreference) => {
    if (disabled) return;
    if (pref !== "cannot" && !hasVehicle) return;
    const existing = preferences.find((p) => p.day === day && inferSlotFromPref(p) === slot);
    if (existing) {
      onChange(
        preferences.map((p) =>
          p === existing ? { ...p, slot, preference: pref } : p,
        ),
      );
    } else {
      onChange([
        ...preferences,
        {
          day,
          direction: (slot === "am" ? "morning" : "afternoon") as "morning" | "afternoon",
          slot,
          preference: pref,
        },
      ]);
    }
  };

  const slotLabels: { slot: "am" | "pm_early" | "pm_late"; label: string; time: string }[] = [
    { slot: "am", label: "AM", time: MORNING_LABEL },
    { slot: "pm_early", label: "PM", time: PM_EARLY_LABEL },
    { slot: "pm_late", label: "PM", time: PM_LATE_LABEL },
  ];

  return (
    <div className="drive-template-grid" data-testid="drive-preference-grid">
      {TEMPLATE_DAYS.map((day) => {
        const dayLabel = WEEKDAY_LABELS[day];
        const isWednesday = day === 3;
        return (
          <div className="drive-template-day-group" key={day}>
            <strong className="drive-template-day">{dayLabel}</strong>
            {slotLabels.map(({ slot, label, time }) => {
              const entry = preferences.find((p) => p.day === day && inferSlotFromPref(p) === slot);
              const current = entry?.preference ?? "cannot";
              const ariaLabel = slot === "am" ? "morning" : slot === "pm_early" ? "early afternoon" : "late afternoon";
              const displayTime = slot === "pm_early" && isWednesday ? "2:10 PM" : time;
              return (
                <div className="drive-template-slot-row" key={slot}>
                  <span className="drive-template-slot-label">{label}<small>{displayTime}</small></span>
                  <div
                    className="drive-segments"
                    role="group"
                    aria-label={`${dayLabel} ${ariaLabel}`}
                  >
                    {(["prefer", "can", "cannot"] as const).map((pref) => {
                      const active = current === pref;
                      const blocked = pref !== "cannot" && !hasVehicle;
                      return (
                        <button
                          key={pref}
                          className={`drive-segment drive-segment--${pref}${active ? " drive-segment--active" : ""}`}
                          disabled={disabled || blocked}
                          onClick={() => update(day, slot, pref)}
                          aria-pressed={active}
                          aria-label={preferenceLabel(pref)}
                          type="button"
                        >
                          {pref === "prefer" ? "Prefer" : pref === "can" ? "Can" : "Can't"}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        );
      })}
      <p className="drive-template-caption">Prefer = you'd like to drive · Can = you can if needed · Can't = not available</p>
    </div>
  );
}

function RideNeedsGrid({
  children,
  needs,
  onChange,
  disabled,
}: {
  children: Tables<"children">[];
  needs: DefaultRideNeed[];
  onChange: (next: DefaultRideNeed[]) => void;
  disabled: boolean;
}) {
  type PmState = "none" | "pm_early" | "pm_late" | "pm_either";

  const toggleAm = (childId: string, day: number) => {
    if (disabled) return;
    const existing = needs.find(
      (n) => n.child_id === childId && n.day === day && n.direction === "morning",
    );
    if (existing) {
      onChange(needs.map((n) => (n === existing ? { ...n, needs_ride: !n.needs_ride } : n)));
    } else {
      onChange([...needs, { child_id: childId, day, direction: "morning" as const, slot: "am" as const, needs_ride: true }]);
    }
  };

  const setPm = (childId: string, day: number, state: PmState) => {
    if (disabled) return;
    const filtered = needs.filter(
      (n) => !(n.child_id === childId && n.day === day && n.direction === "afternoon"),
    );
    if (state === "none") {
      onChange(filtered);
    } else {
      onChange([...filtered, { child_id: childId, day, direction: "afternoon" as const, slot: state, needs_ride: true }]);
    }
  };

  const getPmState = (childId: string, day: number): PmState => {
    const entry = needs.find(
      (n) => n.child_id === childId && n.day === day && n.direction === "afternoon",
    );
    if (!entry || !entry.needs_ride) return "none";
    return (entry.slot ?? "pm_late") as PmState;
  };

  const pmOptions: { value: PmState; label: string }[] = [
    { value: "pm_early", label: PM_EARLY_LABEL.replace(" PM", "") },
    { value: "pm_late", label: PM_LATE_LABEL.replace(" PM", "") },
    { value: "pm_either", label: "Either" },
    { value: "none", label: "No ride" },
  ];

  return (
    <div className="ride-needs-grid" data-testid="ride-needs-grid">
      <div className="ride-needs-header" aria-hidden="true">
        <span />
        <span className="drive-template-header-label">AM<small>{MORNING_LABEL}</small></span>
        <span className="drive-template-header-label ride-needs-header-pm">Afternoon<small>{PM_EARLY_LABEL} / {PM_LATE_LABEL}</small></span>
      </div>
      {children.map((child) => (
        <div className="ride-needs-child" key={child.id}>
          <strong className="ride-needs-name">{child.first_name}</strong>
          {TEMPLATE_DAYS.map((day) => {
            const dayLabel = WEEKDAY_LABELS[day];
            const isWednesday = day === 3;
            const dayPmOptions = isWednesday
              ? pmOptions.map((o) => o.value === "pm_early" ? { ...o, label: "2:10" } : o)
              : pmOptions;
            const amEntry = needs.find(
              (n) => n.child_id === child.id && n.day === day && n.direction === "morning",
            );
            const amRiding = amEntry?.needs_ride ?? false;
            const pmState = getPmState(child.id, day);
            return (
              <div className="ride-needs-row" key={day}>
                <span className="ride-needs-day">{dayLabel}</span>
                <button
                  className={amRiding ? "ride-pill ride-pill--on" : "ride-pill"}
                  disabled={disabled}
                  onClick={() => toggleAm(child.id, day)}
                  aria-pressed={amRiding}
                  aria-label={`${child.first_name} ${dayLabel} morning`}
                  type="button"
                >
                  AM
                </button>
                <div className="ride-needs-pm" role="group" aria-label={`${child.first_name} ${dayLabel} afternoon`}>
                  {dayPmOptions.map((opt) => {
                    const active = pmState === opt.value;
                    return (
                      <button
                        key={opt.value}
                        className={`ride-pm-segment${active ? " ride-pm-segment--active" : ""}`}
                        disabled={disabled}
                        onClick={() => setPm(child.id, day, opt.value)}
                        aria-pressed={active}
                        type="button"
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ))}
      <p className="drive-template-caption">Tap AM for mornings. For afternoons, pick 4:20 (2:10 Wed), 5:15, Either, or No ride.</p>
    </div>
  );
}

function upscaleGoogleAvatar(url: string): string {
  if (url.includes("googleusercontent.com") && url.match(/=s\d+-c$/)) {
    return url.replace(/=s\d+-c$/, "=s400-c");
  }
  return url;
}

function PhotoButton({
  url,
  name,
  className,
}: {
  url: string | null;
  name: string;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const { screenRef } = useScreenPortal();
  if (!url) {
    return (
      <span className={className} aria-hidden="true">
        <PersonIcon />
      </span>
    );
  }
  const displayUrl = upscaleGoogleAvatar(url);
  return (
    <>
      <button
        type="button"
        className={className}
        aria-label={`View photo of ${name}`}
        onClick={() => setOpen(true)}
      >
        <img src={displayUrl} alt="" />
      </button>
      {open && screenRef.current
        ? createPortal(
            <div className="photo-overlay" data-testid="photo-lightbox" onClick={() => setOpen(false)}>
              <div className="photo-overlay-bar">
                <strong>{name}</strong>
                <button type="button" aria-label="Close" onClick={() => setOpen(false)}>
                  <Cross2Icon width="18" height="18" />
                </button>
              </div>
              <div className="photo-overlay-image">
                <img src={displayUrl} alt={`Photo of ${name}`} />
              </div>
            </div>,
            screenRef.current,
          )
        : null}
    </>
  );
}

function AssignmentRow({
  trip,
  vehicle,
  riderCount,
  status,
  isToday,
  onClick,
}: {
  trip: Tables<"trips">;
  vehicle: Tables<"vehicles">;
  riderCount: number;
  status: AssignmentStatus;
  isToday?: boolean;
  onClick?: () => void;
}) {
  const period = trip.direction === "morning" ? "Morning" : `Afternoon · ${formatMeetingTime(trip.meeting_time)}`;
  const PeriodIcon = trip.direction === "morning" ? SunIcon : MoonIcon;
  const dateInfo = formatTripDate(trip.service_date);
  const confirmed = status === "confirmed";
  const declined = status === "declined";
  const released = status === "released";
  const expired = status === "expired";

  return (
    <article
      className={`assignment-row${isToday ? " assignment-row--today" : ""}${onClick ? " assignment-row--clickable" : ""}`}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      data-testid={onClick ? "assignment-row-button" : undefined}
    >
      <span className={`period-icon ${trip.direction === "morning" ? "period-icon--morning" : "period-icon--afternoon"}`}>
        <PeriodIcon width="22" height="22" />
      </span>
      <div className="assignment-copy">
        {isToday ? <span className="today-chip">Today</span> : null}
        <div className="assignment-title">
          {isToday
            ? `${dateInfo.weekdayFull} ${period}`
            : `${dateInfo.full} · ${period}`}
        </div>
        {isToday ? <div className="assignment-date-sub">{dateInfo.full}</div> : null}
        <div className="assignment-route">{trip.origin} → {trip.destination}</div>
        <div className="assignment-meta">
          <span>{vehicle.label}</span>
          <span>{riderCount} rider{riderCount !== 1 ? "s" : ""}</span>
        </div>
      </div>
      {onClick ? (
        <span className="assignment-row-chevron"><ChevronRightIcon /></span>
      ) : (
        <span className={`status-label ${confirmed ? "status-label--confirmed" : declined ? "status-label--declined" : released || expired ? "status-label--declined" : "status-label--tentative"}`}>
          {confirmed ? <CheckIcon width="13" height="13" /> : null}
          {confirmed ? "Confirmed" : declined ? "Declined" : released ? "Reassigned" : expired ? "Expired" : "Tentative"}
        </span>
      )}
    </article>
  );
}

// Unified drive card for Today + Upcoming sections. One shape, two variants:
//  - today: teal tint, "Today — Wednesday" header, reserved On my way slot
//  - upcoming: neutral card, "Thursday · Morning" header
// Action row has 3 slots: Drive details (bold, left) | On my way (reserved, middle) | cancel (crimson, right).
// The On my way slot renders null today; when the feature ships it drops into the middle slot
// for Today-driver-confirmed drives, time-gated near meeting_time. No layout rework needed.
function DriveCard({
  trip,
  roster,
  myAssignment,
  householdChildren,
  isToday,
  isUserDriving,
  cancelledRideKeys,
  cancellingRideKey,
  cancelingId,
  working,
  rideWorking,
  onOpenDrive,
  onCancelDrive,
  onCancelRide,
  setCancelingId,
  setCancellingRideKey,
  setRideWorking,
  setCancelledRides,
  homeScheduleVersionId,
  homeScheduleVersionGroupId,
  onAddRideBack,
  onOnMyWay,
  driveStatuses,
  timezone,
  onSetDriverOnMyWay,
  onSetRiderReady,
  onClearDriveStatus,
  onMessageParents,
  messageParentsWorking,
  messageParentsError,
}: {
  trip: Tables<"trips">;
  roster: ScheduleRosterEntry;
  myAssignment: MyDriverAssignment | null;
  householdChildren: Tables<"children">[];
  isToday: boolean;
  isUserDriving: boolean;
  cancelledRideKeys: Set<string>;
  cancellingRideKey: string | null;
  cancelingId: string | null;
  working: boolean;
  rideWorking: boolean;
  onOpenDrive: (assignmentId: string) => void;
  onCancelDrive: (assignmentId: string) => void;
  onCancelRide: (childId: string, driverAssignmentId: string, childName: string) => Promise<void>;
  setCancelingId: (id: string | null) => void;
  setCancellingRideKey: (key: string | null) => void;
  setRideWorking: (working: boolean) => void;
  setCancelledRides: (updater: (prev: Set<string>) => Set<string>) => void;
  homeScheduleVersionId: string | null;
  homeScheduleVersionGroupId: string | null;
  onAddRideBack: (childId: string, driverAssignmentId: string, tripId: string, versionId: string, groupId: string) => Promise<void>;
  onOnMyWay?: () => void;
  driveStatuses: DriveStatusEntry[];
  timezone: string;
  onSetDriverOnMyWay?: () => void;
  onSetRiderReady?: (childId: string) => void;
  onClearDriveStatus?: (childId: string | null) => void;
  onMessageParents?: () => void;
  messageParentsWorking?: boolean;
  messageParentsError?: string | null;
}) {
  // Afternoon cards include the pickup time in the headline so an ad hoc
  // custom drive (e.g. 4:50 PM) is never interchangeable with 4:20/5:15.
  const period = trip.direction === "morning"
    ? "Morning"
    : `Afternoon · ${formatMeetingTime(trip.meeting_time)}`;
  const isCustomDrive = trip.slot === "custom";
  const PeriodIcon = trip.direction === "morning" ? SunIcon : MoonIcon;
  const dateInfo = formatTripDate(trip.service_date);
  const riderFirstNames = roster.children.map(c => c.first_name).join(", ");
  const riderCount = roster.children.length;

  const headerLabel = isToday
    ? period
    : `${dateInfo.weekday} · ${period}`;

  // Status: driver "on my way" + per-child "ready"
  const driverStatus = driveStatuses.find(s => s.child_id === null);
  const withinWindow = isToday && isWithinStatusWindow(trip.service_date, trip.meeting_time, timezone);

  // Confirmation state for "on my way" and "mark ready" — prevents accidental
  // taps from sending push notifications to other families.
  const [confirmingOnMyWay, setConfirmingOnMyWay] = useState(false);
  const [confirmingReadyChildId, setConfirmingReadyChildId] = useState<string | null>(null);

  if (isUserDriving && myAssignment) {
    const isConfirmed = myAssignment.assignment.status === "confirmed";
    const isCanceling = cancelingId === myAssignment.assignment.id;
    return (
      <article className={`drive-card${isToday ? " drive-card--today" : " drive-card--upcoming"}`} data-testid={isToday ? "today-drive-card" : "upcoming-drive-card"}>
        <div className="drive-card-header">
          <span className="drive-card-period">
            <PeriodIcon width="16" height="16" />
            <strong>{headerLabel}</strong>
            {isCustomDrive && <span className="extra-drive-chip">Extra drive</span>}
          </span>
          <small className="drive-card-route">{formatMeetingTime(trip.meeting_time)}</small>
        </div>
        <div className="drive-card-body">
          <span className="drive-card-role drive-card-role--driving">You're driving</span>
          <div className="drive-card-roster">
            <strong>{roster.vehicle.label}</strong>
            <span>{riderCount} rider{riderCount !== 1 ? "s" : ""}: {riderFirstNames}</span>
          </div>
        </div>
        {onMessageParents ? (
          <div className="drive-card-message-row">
            <button
              className="drive-message-parents"
              data-testid="drive-message-parents"
              onClick={onMessageParents}
              disabled={messageParentsWorking}
            >
              <ChatBubbleIcon width="13" height="13" />
              {messageParentsWorking ? "Opening…" : "Message parents"}
            </button>
            {messageParentsError ? <span className="drive-card-message-error" role="alert">{messageParentsError}</span> : null}
          </div>
        ) : null}
        {isCanceling ? (
          <div className="today-card-cancel-confirm" data-testid={`cancel-confirm-${myAssignment.assignment.id}`}>
            <p>Cancel this drive? Affected families will be notified immediately.</p>
            <button
              className="decline-button"
              data-testid={`confirm-cancel-${myAssignment.assignment.id}`}
              disabled={working}
              onClick={() => {
                void onCancelDrive(myAssignment.assignment.id);
                setCancelingId(null);
              }}
            >
              {working ? "Canceling…" : "Yes, cancel drive"}
            </button>
            <button className="text-button" disabled={working} onClick={() => setCancelingId(null)}>Keep drive</button>
          </div>
        ) : (
          <div className="drive-card-actions">
            <button
              className="today-card-drive-link"
              data-testid={`today-drive-status-${myAssignment.assignment.id}`}
              onClick={() => onOpenDrive(myAssignment.assignment.id)}
            >
              Drive details <ChevronRightIcon />
            </button>
            {/* On my way button — only for Today, confirmed, within the status time window */}
            {withinWindow && isConfirmed && onSetDriverOnMyWay ? (
              driverStatus ? (
                <span className="drive-status-line" data-testid={`driver-on-my-way-${myAssignment.assignment.id}`}>
                  <span className="drive-status-dot drive-status-dot--green" /> On my way · {new Date(driverStatus.set_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: timezone })}
                </span>
              ) : confirmingOnMyWay ? (
                <div className="drive-status-confirm" data-testid={`on-my-way-confirm-${myAssignment.assignment.id}`}>
                  <p>Let the other families know you're on your way?</p>
                  <button
                    className="on-my-way-button"
                    data-testid={`confirm-on-my-way-${myAssignment.assignment.id}`}
                    onClick={() => { onSetDriverOnMyWay(); setConfirmingOnMyWay(false); }}
                  >
                    Yes, I'm on my way
                  </button>
                  <button className="text-button" onClick={() => setConfirmingOnMyWay(false)}>Not yet</button>
                </div>
              ) : (
                <button
                  className="on-my-way-button"
                  data-testid={`on-my-way-${myAssignment.assignment.id}`}
                  onClick={() => setConfirmingOnMyWay(true)}
                >
                  I'm on my way
                </button>
              )
            ) : null}
            {isConfirmed ? (
              <button
                className="today-card-cancel-link"
                data-testid={`cancel-drive-${myAssignment.assignment.id}`}
                disabled={working}
                onClick={() => setCancelingId(myAssignment.assignment.id)}
              >
                Can't make this drive
              </button>
            ) : null}
          </div>
        )}
      </article>
    );
  }

  // Passenger branch: one card per household child with a roster on this trip.
  const childCards = householdChildren.map((child) => {
    const rideKey = `${child.id}:${trip.id}`;
    const childRoster = roster.children.some(c => c.id === child.id) ? roster : null;
    if (!childRoster) return null;
    const isCancelling = cancellingRideKey === `${child.id}:${trip.id}:${childRoster.driverAssignment.id}`;
    if (isCancelling) {
      return (
        <article className={`drive-card${isToday ? " drive-card--today" : " drive-card--upcoming"}`} key={child.id} data-testid={`cancel-ride-confirm-${child.id}`}>
          <div className="drive-card-header">
            <span className="drive-card-period">
              <PeriodIcon width="16" height="16" />
              <strong>{headerLabel}</strong>
            </span>
            <small className="drive-card-route">{formatMeetingTime(trip.meeting_time)}</small>
          </div>
          <div className="drive-card-body">
            <span className="drive-card-role">{child.first_name} riding with {childRoster.driverProfile.full_name}</span>
            <div className="drive-card-roster">
              <strong>{childRoster.vehicle.label}</strong>
              <span>{childRoster.children.length} rider{childRoster.children.length !== 1 ? "s" : ""}: {childRoster.children.map(c => c.first_name).join(", ")}</span>
            </div>
          </div>
          <div className="today-card-cancel-confirm">
            <p>Cancel {child.first_name}'s ride? {childRoster.driverProfile.full_name} will be notified.</p>
            <button
              className="decline-button"
              data-testid={`confirm-cancel-ride-${child.id}`}
              disabled={rideWorking}
              onClick={async () => {
                setRideWorking(true);
                try {
                  await onCancelRide(child.id, childRoster.driverAssignment.id, `${child.first_name} ${child.last_name}`);
                  setCancelledRides(prev => new Set(prev).add(rideKey));
                  setCancellingRideKey(null);
                } catch (e) {
                  console.error("[carpool] cancel ride failed:", e);
                } finally {
                  setRideWorking(false);
                }
              }}
            >
              {rideWorking ? "Canceling…" : "Yes, cancel ride"}
            </button>
            <button className="text-button" disabled={rideWorking} onClick={() => setCancellingRideKey(null)}>Keep ride</button>
          </div>
        </article>
      );
    }
    if (cancelledRideKeys.has(rideKey)) {
      return (
        <article className={`drive-card drive-card--cancelled${isToday ? " drive-card--today" : ""}`} key={child.id}>
          <div className="drive-card-header">
            <span className="drive-card-period">
              <PeriodIcon width="16" height="16" />
              <strong>{headerLabel}</strong>
            </span>
          </div>
          <div className="drive-card-body">
            <span className="drive-card-role">{child.first_name}'s ride cancelled</span>
          </div>
          <button
            className="today-card-addback-link"
            data-testid={`add-ride-back-${child.id}`}
            disabled={rideWorking}
            onClick={async () => {
              if (!homeScheduleVersionId || !homeScheduleVersionGroupId) return;
              setRideWorking(true);
              try {
                await onAddRideBack(
                  child.id,
                  childRoster.driverAssignment.id,
                  trip.id,
                  homeScheduleVersionId,
                  homeScheduleVersionGroupId,
                );
                setCancelledRides(prev => {
                  const next = new Set(prev);
                  next.delete(rideKey);
                  return next;
                });
              } catch (e) {
                console.error("[carpool] add ride back failed:", e);
              } finally {
                setRideWorking(false);
              }
            }}
          >
            Add {child.first_name}'s ride back
          </button>
        </article>
      );
    }
    return (
      <article className={`drive-card${isToday ? " drive-card--today" : " drive-card--upcoming"}`} key={child.id}>
        <div className="drive-card-header">
          <span className="drive-card-period">
            <PeriodIcon width="16" height="16" />
            <strong>{headerLabel}</strong>
            {isCustomDrive && <span className="extra-drive-chip">Extra drive</span>}
          </span>
          <small className="drive-card-route">{formatMeetingTime(trip.meeting_time)}</small>
        </div>
        <div className="drive-card-body">
          <span className="drive-card-role">
            {child.first_name} riding with {childRoster.driverProfile.full_name}
            {withinWindow && driverStatus ? (
              <span className="drive-status-line drive-status-line--inline" data-testid={`driver-on-my-way-${roster.driverAssignment.id}`}>
                <span className="drive-status-dot drive-status-dot--green" /> On my way
              </span>
            ) : null}
          </span>
          <div className="drive-card-roster">
            <strong>{childRoster.vehicle.label}</strong>
            <span>{childRoster.children.length} rider{childRoster.children.length !== 1 ? "s" : ""}: {childRoster.children.map(c => c.first_name).join(", ")}</span>
          </div>
        </div>
        {onMessageParents ? (
          <div className="drive-card-message-row">
            <button
              className="drive-message-parents"
              data-testid="drive-message-parents"
              onClick={onMessageParents}
              disabled={messageParentsWorking}
            >
              <ChatBubbleIcon width="13" height="13" />
              {messageParentsWorking ? "Opening…" : "Message parents"}
            </button>
            {messageParentsError ? <span className="drive-card-message-error" role="alert">{messageParentsError}</span> : null}
          </div>
        ) : null}
        <div className="drive-card-actions">
          <button
            className="today-card-drive-link"
            data-testid={`today-drive-status-${childRoster.driverAssignment.id}`}
            onClick={() => onOpenDrive(childRoster.driverAssignment.id)}
          >
            Drive details <ChevronRightIcon />
          </button>
          {(() => {
            const childStatus = driveStatuses.find(s => s.child_id === child.id);
            // Rider "ready" roll call is morning-only: kids are picked up from
            // home in the morning (driver needs to know they're at the curb),
            // but in the afternoon they're all at school together — no "ready"
            // status needed.
            if (withinWindow && onSetRiderReady && trip.direction === "morning") {
              if (childStatus) {
                return (
                  <span className="drive-status-line" data-testid={`rider-ready-${child.id}`}>
                    <span className="drive-status-dot drive-status-dot--green" /> On my way · {new Date(childStatus.set_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: timezone })}
                  </span>
                );
              }
              if (confirmingReadyChildId === child.id) {
                return (
                  <div className="drive-status-confirm" data-testid={`mark-ready-confirm-${child.id}`}>
                    <p>Let the other families know you're on your way?</p>
                    <button
                      className="rider-ready-button"
                      data-testid={`confirm-mark-ready-${child.id}`}
                      onClick={() => { onSetRiderReady(child.id); setConfirmingReadyChildId(null); }}
                    >
                      Yes, I'm on my way
                    </button>
                    <button className="text-button" onClick={() => setConfirmingReadyChildId(null)}>Not yet</button>
                  </div>
                );
              }
              return (
                <button
                  className="rider-ready-button"
                  data-testid={`mark-ready-${child.id}`}
                  onClick={() => setConfirmingReadyChildId(child.id)}
                >
                  I'm on my way
                </button>
              );
            }
            return null;
          })()}
          <button
            className="today-card-cancel-link"
            data-testid={`cancel-ride-${child.id}`}
            disabled={rideWorking}
            onClick={() => setCancellingRideKey(`${child.id}:${trip.id}:${childRoster.driverAssignment.id}`)}
          >
            Cancel {child.first_name}'s ride
          </button>
        </div>
      </article>
    );
  });
  return <>{childCards.filter(Boolean)}</>;
}

// Ad hoc custom drives: minimal offer form. Any parent with an active
// vehicle can offer a one-off drive at an arbitrary time on a remaining
// day of the published week; other families add their kids first-come-
// first-served from the drive detail screen. Offers require the week's
// PUBLISHED schedule (decision 2026-09-27) — the Home button is
// visible-but-disabled pre-publish, so this sheet only opens post-publish.
function OfferCustomDriveSheet({
  open,
  onOpenChange,
  dates,
  householdChildren,
  vehicle,
  working,
  error,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dates: string[];
  householdChildren: Tables<"children">[];
  vehicle: Tables<"vehicles"> | null;
  working: boolean;
  error: string | null;
  onSubmit: (date: string, direction: "morning" | "afternoon", time: string, childIds: string[]) => Promise<void>;
}) {
  const [date, setDate] = useState<string | null>(null);
  const [direction, setDirection] = useState<"morning" | "afternoon">("afternoon");
  const [time, setTime] = useState("");
  const [selectedChildren, setSelectedChildren] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (dates.length > 0 && (!date || !dates.includes(date))) setDate(dates[0]);
  }, [dates.join(",")]);

  const timeValid = /^([01]\d|2[0-3]):[0-5]\d$/.test(time.trim());
  const todayStr = todayInTimezone();
  const isToday = date === todayStr;
  const nowMinutes = new Date().getHours() * 60 + new Date().getMinutes();
  const [h, m] = timeValid ? time.trim().split(":").map(Number) : [0, 0];
  const timeInFuture = !isToday || (timeValid && h * 60 + m > nowMinutes);

  const toggleChild = (childId: string) => {
    setSelectedChildren((prev) => {
      const next = new Set(prev);
      if (next.has(childId)) next.delete(childId);
      else next.add(childId);
      return next;
    });
  };

  const seatsTaken = selectedChildren.size;
  const overCapacity = vehicle !== null && seatsTaken > vehicle.child_passenger_capacity;

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Offer an extra drive"
      description="A one-off drive at a custom time. Other families can add their kids from the schedule."
    >
      {error ? <div className="auth-error" role="alert" style={{ marginBottom: 12 }}>{error}</div> : null}
      {dates.length === 0 ? (
        <p className="helper-copy">No remaining school days this week — the schedule publishes Sunday evening.</p>
      ) : (
        <>
          <p className="offer-field-label">Day</p>
          <div className="offer-chip-row">
            {dates.map((d) => (
              <button
                key={d}
                type="button"
                className={`offer-chip${date === d ? " offer-chip--active" : ""}`}
                onClick={() => setDate(d)}
              >
                {formatTripDate(d).weekday}
              </button>
            ))}
          </div>

          <p className="offer-field-label">Direction</p>
          <div className="offer-chip-row">
            <button type="button" className={`offer-chip${direction === "morning" ? " offer-chip--active" : ""}`} onClick={() => setDirection("morning")}>Morning · to school</button>
            <button type="button" className={`offer-chip${direction === "afternoon" ? " offer-chip--active" : ""}`} onClick={() => setDirection("afternoon")}>Afternoon · from school</button>
          </div>

          <p className="offer-field-label">Pickup time (24-hour, e.g. 16:50)</p>
          <KeyboardInput
            value={time}
            onChange={(event) => setTime(event.target.value)}
            placeholder="16:50"
            autoComplete="off"
            data-testid="offer-time-input"
          />
          {isToday && timeValid && !timeInFuture ? (
            <p className="helper-copy" style={{ color: "#b91c1c" }}>That time has already passed today.</p>
          ) : null}

          {householdChildren.length > 0 ? (
            <>
              <p className="offer-field-label">Your kids on this drive</p>
              <div className="offer-chip-row">
                {householdChildren.map((child) => (
                  <button
                    key={child.id}
                    type="button"
                    className={`offer-chip${selectedChildren.has(child.id) ? " offer-chip--active" : ""}`}
                    onClick={() => toggleChild(child.id)}
                  >
                    {child.first_name}
                  </button>
                ))}
              </div>
            </>
          ) : null}

          <p className="helper-copy">
            {vehicle
              ? `${vehicle.label} · ${vehicle.child_passenger_capacity} seats${seatsTaken > 0 ? ` · ${Math.max(0, vehicle.child_passenger_capacity - seatsTaken)} open for other kids` : ""}`
              : "No active vehicle on your account."}
          </p>
          {overCapacity ? (
            <p className="helper-copy" style={{ color: "#b91c1c" }}>Your car doesn't seat that many kids.</p>
          ) : null}

          <button
            className="primary-button"
            data-testid="offer-submit"
            disabled={working || !date || !timeValid || !timeInFuture || overCapacity}
            onClick={() => {
              if (date) void onSubmit(date, direction, time.trim(), [...selectedChildren]);
            }}
          >
            {working ? "Offering…" : "Offer this drive"}
          </button>
        </>
      )}
    </BottomSheet>
  );
}

function HomeScreen({
  myAssignments,
  assignmentsLoading,
  assignmentsError,
  confirmError,
  schedulePublished,
  hasHomeSchedule,
  homeSchedule,
  homeScheduleVersionId,
  homeScheduleError,
  familyChildInSchedule,
  onConfirmAll,
  onReview,
  onCoverage,
  onCheckIn,
  onDirectory,
  onAccount,
  onFaq,
  onRetryAssignments,
  onVolunteer,
  onVolunteerUncovered,
  onCancelDrive,
  onReaccept,
  working,
  volunteerWorking,
  volunteerError,
  avatarUrl,
  weekStartsOn,
  weekHasNoTrips,
  confirmationDeadline,
  checkinDeadline,
  declinedAlerts,
  uncoveredAlerts,
  pendingIncomingReassignments,
  onAcceptReassignment,
  onDeclineReassignment,
  reassignmentWorking,
  reassignmentProfileById,
  reassignmentSchedule,
  showPushBanner,
  onAllowPush,
  onDismissPush,
  pushSubscribing,
  showIOSInstallBanner,
  onDismissIOSInstall,
  timezone,
  todayDate,
  onOpenDrive,
  showAvatarNudge,
  householdId,
  householdChildren,
  onCancelRide,
  onAddRideBack,
  driveStatuses,
  onSetDriverOnMyWay,
  onSetRiderReady,
  onClearDriveStatus,
  canOfferCustomDrive,
  onOfferCustomDrive,
  onDriveMessageParents,
  driveMsgWorking,
  driveMsgError,
}: {
  myAssignments: MyDriverAssignment[];
  assignmentsLoading: boolean;
  assignmentsError: string | null;
  confirmError: string | null;
  schedulePublished: boolean;
  hasHomeSchedule: boolean;
  homeSchedule: ScheduleVersionWithRosters | null;
  homeScheduleVersionId: string | null;
  homeScheduleError: string | null;
  familyChildInSchedule: boolean;
  onConfirmAll: () => void;
  onReview: () => void;
  onCoverage: () => void;
  onCheckIn: () => void;
  onDirectory: () => void;
  onAccount: () => void;
  onFaq: () => void;
  onRetryAssignments: () => void;
  onVolunteer: (assignmentId: string) => void;
  onVolunteerUncovered: (tripId: string, versionId: string) => void;
  onCancelDrive: (assignmentId: string) => void;
  onReaccept: (assignmentId: string) => void;
  working: boolean;
  volunteerWorking: boolean;
  volunteerError: string | null;
  avatarUrl: string | null;
  weekStartsOn: string | null;
  weekHasNoTrips: boolean;
  confirmationDeadline: string | null;
  checkinDeadline: string | null;
  declinedAlerts: DeclinedDriveAlert[];
  uncoveredAlerts: UncoveredChildAlert[];
  pendingIncomingReassignments: ReassignmentRequestRow[];
  onAcceptReassignment: (requestId: string) => void;
  onDeclineReassignment: (requestId: string) => void;
  reassignmentWorking: boolean;
  reassignmentProfileById: Map<string, { full_name: string; avatar_url: string | null }>;
  reassignmentSchedule: ScheduleVersionWithRosters | null;
  showPushBanner: boolean;
  onAllowPush: () => void;
  onDismissPush: () => void;
  pushSubscribing: boolean;
  showIOSInstallBanner: boolean;
  onDismissIOSInstall: () => void;
  timezone: string;
  todayDate: string;
  onOpenDrive: (assignmentId: string) => void;
  showAvatarNudge: boolean;
  householdId: string | null;
  householdChildren: Tables<"children">[];
  onCancelRide: (childId: string, driverAssignmentId: string, childName: string) => Promise<void>;
  onAddRideBack: (childId: string, driverAssignmentId: string, tripId: string, versionId: string, groupId: string) => Promise<void>;
  driveStatuses: Map<string, DriveStatusEntry[]>;
  onSetDriverOnMyWay: (assignmentId: string) => void;
  onSetRiderReady: (assignmentId: string, childId: string) => void;
  onClearDriveStatus: (assignmentId: string, childId: string | null) => void;
  canOfferCustomDrive?: boolean;
  onOfferCustomDrive?: () => void;
  onDriveMessageParents?: (tripId: string, scheduleVersionId: string) => void;
  driveMsgWorking?: boolean;
  driveMsgError?: string | null;
}) {
  const [confirmAllOpen, setConfirmAllOpen] = useState(false);
  const [cancelingId, setCancelingId] = useState<string | null>(null);
  const [cancelledRides, setCancelledRides] = useState<Set<string>>(new Set());
  const [cancellingRideKey, setCancellingRideKey] = useState<string | null>(null);
  const [rideWorking, setRideWorking] = useState(false);
  const activeAssignments = myAssignments.filter(
    (a) => a.assignment.status !== "declined" && a.assignment.status !== "released" && a.assignment.status !== "expired",
  );
  const isPastDriveTime = new Date().getHours() >= 19; // after 7 PM local (Pacific in production)
  // Assignments the current user cancelled (declined) or let expire
  // (expired). These are reachable for re-acceptance from Home when
  // there are no active drives — without this path the cancelled
  // driver would have no way back (Review screen is hidden when
  // activeAssignments is empty).
  // 'released' assignments (another driver took over) are only shown
  // when the drive is NOT covered — i.e., no confirmed/tentative driver
  // exists for the same trip in the published schedule. When another
  // driver is actively driving, hide the released assignment so the
  // original driver doesn't see a stale "re-accept" prompt.
  const reacceptableAssignments = myAssignments.filter((a) => {
    if (isPastDriveTime && a.trip.service_date <= todayDate) return false;
    if (a.assignment.status === "declined" || a.assignment.status === "expired") return true;
    if (a.assignment.status === "released") {
      const rosters = homeSchedule?.rostersByTrip.get(a.trip.id) ?? [];
      const hasActiveDriver = rosters.some(
        (r: ScheduleRosterEntry) => r.driverAssignment.status === "confirmed" || r.driverAssignment.status === "tentative",
      );
      return !hasActiveDriver;
    }
    return false;
  });
  const hasReacceptable = reacceptableAssignments.length > 0;
  const tentative = activeAssignments.filter((a) => a.assignment.status === "tentative");
  const confirmed = activeAssignments.filter((a) => a.assignment.status === "confirmed");
  const allConfirmed = tentative.length === 0 && confirmed.length > 0;
  const noAssignments = activeAssignments.length === 0;
  const hasAlerts = declinedAlerts.length > 0 || uncoveredAlerts.length > 0;
  const isSaturday = new Date(todayDate + "T00:00:00").getDay() === 6;
  const weekEyebrow = weekStartsOn ? weekLabel(weekStartsOn) : "This week";
  const deadlineLabel = confirmationDeadline
    ? new Date(confirmationDeadline).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: timezone })
    : "Sun 7:00 PM";
  const checkinDeadlineLabel = checkinDeadline
    ? new Date(checkinDeadline).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: timezone })
    : "Sat midnight";
  const todaysDrives = activeAssignments.filter((a) => a.trip.service_date === todayDate);
  const hasTodaysDrive = todaysDrives.length > 0 && !isPastDriveTime;
  const todaysTentative = todaysDrives.some((a) => a.assignment.status === "tentative");
  const sortedActiveAssignments = [...activeAssignments].sort((a, b) => {
    const aToday = a.trip.service_date === todayDate ? 0 : 1;
    const bToday = b.trip.service_date === todayDate ? 0 : 1;
    return aToday - bToday;
  });

  return (
    <div className="screen-content home-screen" data-testid="home-screen">
      <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />

      {showPushBanner ? (
        <div className="push-banner" data-testid="push-banner">
          <BellIcon width="20" height="20" />
          <div className="push-banner-body">
            <strong>You're missing messages and notifications</strong>
            <small>Parents can message you directly, and the carpool sends schedule change alerts — but without notifications, you won't know until you open the app.</small>
          </div>
          <button className="primary-button push-banner-allow" disabled={pushSubscribing} onClick={onAllowPush}>
            {pushSubscribing ? "…" : "Enable"}
          </button>
          <button className="text-button push-banner-dismiss" aria-label="Dismiss" onClick={onDismissPush}>
            <Cross2Icon width="14" height="14" />
          </button>
        </div>
      ) : null}

      {showIOSInstallBanner ? (
        <div className="push-banner push-banner--ios" data-testid="ios-install-banner">
          <BellIcon width="20" height="20" />
          <div className="push-banner-body">
            <strong>You're missing messages and notifications</strong>
            <small>Tap <Share2Icon width="11" height="11" style={{ display: "inline", verticalAlign: "middle" }} /> Share, then &ldquo;Add to Home Screen&rdquo; to get messages from parents and schedule alerts.</small>
          </div>
          <button className="text-button push-banner-dismiss" aria-label="Dismiss" onClick={onDismissIOSInstall}>
            <Cross2Icon width="14" height="14" />
          </button>
        </div>
      ) : null}

      {showAvatarNudge ? (
        <button className="avatar-nudge" data-testid="avatar-nudge" onClick={onAccount}>
          <PersonIcon width="20" height="20" />
          <div className="push-banner-body">
            <strong>Add your photo</strong>
            <small>So other parents recognize you in the directory and drive rosters.</small>
          </div>
          <ChevronRightIcon />
        </button>
      ) : null}

      {assignmentsLoading ? (
        <p className="helper-copy">Loading your drives…</p>
      ) : assignmentsError ? (
        <section className="confirmation-hero confirmation-hero--done">
          <span className="eyebrow">{weekEyebrow}</span>
          <h1>We couldn't load your drives</h1>
          <div className="auth-error" role="alert">{assignmentsError}</div>
          <button className="primary-button" data-testid="retry-load-assignments" onClick={onRetryAssignments}>Try again</button>
        </section>
      ) : homeScheduleError ? (
        <section className="confirmation-hero confirmation-hero--done">
          <span className="eyebrow">{weekEyebrow}</span>
          <h1>We couldn't load the schedule</h1>
          <div className="auth-error" role="alert">{homeScheduleError}</div>
          <button className="primary-button" data-testid="retry-load-assignments" onClick={onRetryAssignments}>Try again</button>
        </section>
      ) : weekHasNoTrips && noAssignments && !hasReacceptable ? (
        <section className="confirmation-hero confirmation-hero--done" data-testid="home-no-trips">
          <span className="eyebrow">{weekEyebrow}</span>
          <h1>No carpool trips</h1>
          <p className="hero-support">No check-in is needed for this week.</p>
          <button className="secondary-button" onClick={onCheckIn}>View Next Week</button>
        </section>
      ) : isSaturday ? (
        <section className="confirmation-hero confirmation-hero--done">
          <span className="eyebrow">Check-in</span>
          <h1>Check in for next week</h1>
          <p className="hero-support">Submit by <strong>{checkinDeadlineLabel}</strong>.</p>
          <button className="primary-button" onClick={onCheckIn}>Go to Next Week</button>
        </section>
      ) : noAssignments && !hasReacceptable ? (
        <section className="confirmation-hero confirmation-hero--done">
          <span className="eyebrow">{weekEyebrow}</span>
          {schedulePublished ? (
            hasAlerts ? (
              <>
                <h1>Your child needs a ride</h1>
                <p className="hero-support">Some trips don't have a driver. See the details below or check the full schedule.</p>
                <button className="secondary-button" onClick={onCoverage}>View this week's schedule</button>
              </>
            ) : familyChildInSchedule ? (
              <>
                <h1>Your child's rides are scheduled</h1>
                <p className="hero-support">You're not driving this week. See the full roster on the This Week tab.</p>
                <button className="secondary-button" onClick={onCoverage}>View this week's schedule</button>
              </>
            ) : (
              <>
                <h1>No rides this week</h1>
                <p className="hero-support">Your child isn't in this week's schedule. Check in for next week so the coordinator can include your child.</p>
                <button className="primary-button" onClick={onCheckIn}>Go to Next Week</button>
              </>
            )
          ) : hasHomeSchedule ? (
            <>
              <h1>Schedule is being prepared</h1>
              <p className="hero-support">The coordinator is still working on this week's schedule. Check back after it's published.</p>
            </>
          ) : (
            <>
              <h1>No schedule yet</h1>
              <p className="hero-support">Check in for next week so the coordinator can build the schedule. Submit by <strong>{checkinDeadlineLabel}</strong>.</p>
              <button className="primary-button" onClick={onCheckIn}>Go to Next Week</button>
            </>
          )}
        </section>
      ) : (
        <section className={`confirmation-hero ${allConfirmed && !hasAlerts && !hasReacceptable ? "confirmation-hero--done" : ""}${hasTodaysDrive ? " confirmation-hero--today" : ""}`}>
          <span className="eyebrow">
            {hasTodaysDrive
              ? "TODAY"
              : allConfirmed && !hasAlerts && !hasReacceptable
                ? "This week"
                : "Action needed"}
          </span>
          <h1>
            {hasTodaysDrive
              ? (todaysTentative ? "Confirm your drive today" : "You're driving today")
              : hasReacceptable
                ? (reacceptableAssignments.length === 1 ? "You have a cancelled drive" : "You have cancelled drives")
                : allConfirmed && !hasAlerts
                  ? (schedulePublished ? "You're all set" : "Drives confirmed")
                  : hasAlerts ? "Your child needs a ride" : "Confirm your drives"}
          </h1>
          {!allConfirmed && !hasAlerts && !hasReacceptable && tentative.length > 0 ? (
            <p className="hero-deadline"><strong>Confirm by {deadlineLabel}</strong></p>
          ) : null}
          <p className="hero-support">
            {hasReacceptable
              ? "Re-accept below or contact the coordinator to reassign."
              : allConfirmed && !hasAlerts
                ? (hasTodaysDrive ? null : "We'll remind you before each drive.")
                : hasAlerts
                  ? "See the details below."
                  : (hasTodaysDrive ? "Confirm below before the drive." : "Confirm below before the deadline.")}
          </p>
        </section>
      )}

      {confirmError ? <div className="auth-error" role="alert">{confirmError}</div> : null}

      {(() => {
        if (!schedulePublished || !homeSchedule || !householdId || householdChildren.length === 0) return null;
        const todaysTrips = homeSchedule.trips
          .filter(t => t.service_date === todayDate)
          .sort(tripSlotSort);
        if (todaysTrips.length === 0 || isPastDriveTime) return null;
        const todayInfo = formatTripDate(todayDate);
        return (
          <section className="today-card" data-testid="today-card">
            <div className="home-section-header">
              <strong>Today's drives</strong>
              <span>{todayInfo.full}</span>
            </div>
{todaysTrips.map((trip) => {
              const rosters = (homeSchedule.rostersByTrip.get(trip.id) ?? [])
                .filter(r => r.driverAssignment.status === "tentative" || r.driverAssignment.status === "confirmed");
              const myTripAssignment = myAssignments.find(a =>
                a.trip.id === trip.id &&
                a.assignment.status !== "declined" &&
                a.assignment.status !== "released" &&
                a.assignment.status !== "expired"
              );
              const isUserDrivingThisTrip = !!myTripAssignment;
              return (
                <div className="today-card-trip" key={trip.id}>
                  {isUserDrivingThisTrip && myTripAssignment ? (
                    (() => {
                      const roster = rosters.find(r => r.driverAssignment.id === myTripAssignment.assignment.id);
                      if (!roster) return null;
                      return (
                        <DriveCard
                          trip={trip}
                          roster={roster}
                          myAssignment={myTripAssignment}
                          householdChildren={householdChildren}
                          isToday={true}
                          isUserDriving={true}
                          cancelledRideKeys={cancelledRides}
                          cancellingRideKey={cancellingRideKey}
                          cancelingId={cancelingId}
                          working={working}
                          rideWorking={rideWorking}
                          onOpenDrive={onOpenDrive}
                          onCancelDrive={onCancelDrive}
                          onCancelRide={onCancelRide}
                          setCancelingId={setCancelingId}
                          setCancellingRideKey={setCancellingRideKey}
                          setRideWorking={setRideWorking}
                          setCancelledRides={setCancelledRides}
                          homeScheduleVersionId={homeSchedule?.version.id ?? null}
                          homeScheduleVersionGroupId={homeSchedule?.version.group_id ?? null}
                          onAddRideBack={onAddRideBack}
                          driveStatuses={driveStatuses.get(roster.driverAssignment.id) ?? []}
                          timezone={timezone}
                          onSetDriverOnMyWay={() => onSetDriverOnMyWay(roster.driverAssignment.id)}
                          onSetRiderReady={(childId) => onSetRiderReady(roster.driverAssignment.id, childId)}
                          onClearDriveStatus={(childId) => onClearDriveStatus(roster.driverAssignment.id, childId)}
                          onMessageParents={roster.children.length > 0 && onDriveMessageParents ? () => onDriveMessageParents(trip.id, homeSchedule?.version.id ?? "") : undefined}
                          messageParentsWorking={driveMsgWorking}
                          messageParentsError={driveMsgError}
                        />
                      );
                    })()
                  ) : (
                    <>
{householdChildren.map((child, childIdx) => {
                      const rideKey = `${child.id}:${trip.id}`;
                      const roster = rosters.find(r =>
                        r.children.some(c => c.id === child.id)
                      );
                      // One "Message parents" button per trip, on the first
                      // of the household's riding children — the thread is
                      // shared across the drive, so duplicates are noise.
                      const isFirstChildOnThisDrive = !householdChildren.some((c, i2) =>
                        i2 < childIdx && rosters.some(r => r.children.some(rc => rc.id === c.id))
                      );
                      if (roster) {
                        return (
                          <DriveCard
                            key={child.id}
                            trip={trip}
                            roster={roster}
                            myAssignment={null}
                            householdChildren={[child]}
                            isToday={true}
                            isUserDriving={false}
                            cancelledRideKeys={cancelledRides}
                            cancellingRideKey={cancellingRideKey}
                            cancelingId={cancelingId}
                            working={working}
                            rideWorking={rideWorking}
                            onOpenDrive={onOpenDrive}
                            onCancelDrive={onCancelDrive}
                            onCancelRide={onCancelRide}
                            setCancelingId={setCancelingId}
                            setCancellingRideKey={setCancellingRideKey}
                            setRideWorking={setRideWorking}
                            setCancelledRides={setCancelledRides}
                            homeScheduleVersionId={homeSchedule?.version.id ?? null}
                            homeScheduleVersionGroupId={homeSchedule?.version.group_id ?? null}
                            onAddRideBack={onAddRideBack}
                            driveStatuses={driveStatuses.get(roster.driverAssignment.id) ?? []}
                            timezone={timezone}
                            onSetDriverOnMyWay={() => onSetDriverOnMyWay(roster.driverAssignment.id)}
                            onSetRiderReady={(childId) => onSetRiderReady(roster.driverAssignment.id, childId)}
                            onClearDriveStatus={(childId) => onClearDriveStatus(roster.driverAssignment.id, childId)}
                            onMessageParents={isFirstChildOnThisDrive && roster.children.length > 0 && onDriveMessageParents ? () => onDriveMessageParents(trip.id, homeSchedule?.version.id ?? "") : undefined}
                            messageParentsWorking={driveMsgWorking}
                            messageParentsError={driveMsgError}
                          />
                        );
                      }
                        if (cancelledRides.has(rideKey)) {
                          return (
                            <div className="today-card-ride today-card-ride--cancelled" key={child.id}>
                              <span><strong>{child.first_name}'s</strong> ride cancelled</span>
                              <button
                                className="today-card-addback-link"
                                data-testid={`add-ride-back-${child.id}`}
                                disabled={rideWorking}
                                onClick={async () => {
                                  if (!homeSchedule) return;
                                  setRideWorking(true);
                                  try {
                                    await onAddRideBack(
                                      child.id,
                                      rosters[0]?.driverAssignment.id ?? "",
                                      trip.id,
                                      homeSchedule.version.id,
                                      homeSchedule.version.group_id,
                                    );
                                    setCancelledRides(prev => {
                                      const next = new Set(prev);
                                      next.delete(rideKey);
                                      return next;
                                    });
                                  } catch (e) {
                                    console.error("[carpool] add ride back failed:", e);
                                  } finally {
                                    setRideWorking(false);
                                  }
                                }}
                              >
                                Add {child.first_name}'s ride back
                              </button>
                            </div>
                          );
                        }
                        // Custom-drive coverage: a seat on an extra drive for the same
                        // date+direction satisfies this leg's need — the
                        // child is not "missing a ride" here (production
                        // incident 2026-09-27). The extra drive renders as
                        // its own leg below with the child in its roster.
                        const coveringCustomTrip = (homeSchedule?.trips ?? []).find(
                          (t) =>
                            t.id !== trip.id &&
                            t.slot === "custom" &&
                            t.service_date === trip.service_date &&
                            t.direction === trip.direction &&
                            (homeSchedule?.rostersByTrip.get(t.id) ?? []).some(
                              (r) =>
                                (r.driverAssignment.status === "tentative" || r.driverAssignment.status === "confirmed") &&
                                r.children.some((c) => c.id === child.id),
                            ),
                        );
                        if (coveringCustomTrip) {
                          return (
                            <div className="today-card-ride today-card-ride--covered" key={child.id}>
                              <span>Riding the {formatMeetingTime(coveringCustomTrip.meeting_time)} extra drive</span>
                            </div>
                          );
                        }
                        return (
                          <div className="today-card-ride today-card-ride--none" key={child.id}>
                            <span>No {trip.direction === "morning" ? "morning" : formatMeetingTime(trip.meeting_time)} ride for <strong>{child.first_name}</strong></span>
                          </div>
                        );
                      })}
                    </>
                  )}
                </div>
              );
            })}
          </section>
        );
      })()}

      {declinedAlerts.length > 0 ? (
<section className="decline-alert" data-testid="decline-alert" aria-labelledby="decline-alert-heading">
          <div className="home-section-header home-section-header--alert">
            <h2 id="decline-alert-heading"><ExclamationTriangleIcon width="18" height="18" style={{ display: "inline", verticalAlign: "middle", marginRight: "6px" }} />Your child's drive was cancelled</h2>
          </div>
          <p className="decline-alert-body">
            A driver declined the following {declinedAlerts.length === 1 ? "trip" : "trips"} that include your child. Another parent on the route can take it over.
          </p>
          {volunteerError ? <div className="auth-error" role="alert">{volunteerError}</div> : null}
          <ul className="decline-alert-list">
            {declinedAlerts.map((alert) => (
              <li key={alert.assignment.id}>
                <div className="decline-alert-trip">
                  <strong>{tripLabel(alert.trip)}</strong>
                  <span className="decline-alert-children">
                    {alert.myChildren.map((c) => `${c.first_name} ${c.last_name}`).join(", ")}
                  </span>
                </div>
                {(() => {
                  const riderCount = alert.children.length;
                  const capacity = alert.volunteerVehicleCapacity;
                  const tooSmall = capacity !== null && capacity < riderCount;
                  const noVehicle = capacity === null;
                  return (
                    <>
                      <p className="decline-alert-meta">
                        {riderCount} child{riderCount !== 1 ? "ren" : ""} need{riderCount === 1 ? "s" : ""} a ride
                        {capacity !== null ? ` · Your car seats ${capacity}` : ""}
                        {tooSmall ? ` — not enough seats` : ""}
                      </p>
                      <button
                        className="primary-button decline-alert-volunteer"
                        data-testid={`volunteer-${alert.assignment.id}`}
                        disabled={volunteerWorking || tooSmall || noVehicle}
                        onClick={() => onVolunteer(alert.assignment.id)}
                      >
                        <CheckIcon width="18" height="18" /> {noVehicle ? "No vehicle" : tooSmall ? "Car too small" : "I can drive"}
                      </button>
                    </>
                  );
                })()}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {uncoveredAlerts.length > 0 ? (
        <section className="decline-alert" data-testid="uncovered-alert" aria-labelledby="uncovered-heading">
          <div className="home-section-header home-section-header--alert">
            <h2 id="uncovered-heading"><ExclamationTriangleIcon width="18" height="18" style={{ display: "inline", verticalAlign: "middle", marginRight: "6px" }} />Your child needs a ride</h2>
          </div>
          <p className="decline-alert-body">
            The schedule doesn't have a driver for the following {uncoveredAlerts.length === 1 ? "trip" : "trips"}. You can volunteer to drive or contact the admin.
          </p>
          {volunteerError ? <div className="auth-error" role="alert">{volunteerError}</div> : null}
          <ul className="decline-alert-list">
            {uncoveredAlerts.map((alert) => {
              const riderCount = alert.children.length;
              const capacity = alert.volunteerVehicleCapacity;
              const tooSmall = capacity !== null && capacity < riderCount;
              return (
                <li key={alert.trip.id}>
                  <div className="decline-alert-trip">
                    <strong>{tripLabel(alert.trip)}</strong>
                    <span className="decline-alert-children">
                      {alert.children.map((c) => `${c.first_name} ${c.last_name}`).join(", ")}
                    </span>
                  </div>
                  <p className="decline-alert-meta">
                    {riderCount} child{riderCount !== 1 ? "ren" : ""} need{riderCount === 1 ? "s" : ""} a ride
                    {capacity !== null ? ` · Your car seats ${capacity}` : ""}
                    {tooSmall ? ` — not enough seats` : ""}
                  </p>
                  <button
                    className="primary-button decline-alert-volunteer"
                    data-testid={`volunteer-uncovered-${alert.trip.id}`}
                    disabled={volunteerWorking || tooSmall || capacity === null}
                    onClick={() => onVolunteerUncovered(alert.trip.id, homeScheduleVersionId ?? "")}
                  >
                    <CheckIcon width="18" height="18" /> {capacity === null ? "No vehicle" : tooSmall ? "Car too small" : "I can drive"}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {pendingIncomingReassignments.length > 0 ? (
        <section className="decline-alert" data-testid="reassignment-alert" aria-labelledby="reassignment-heading">
          <div className="home-section-header home-section-header--alert">
            <h2 id="reassignment-heading"><ExclamationTriangleIcon width="18" height="18" style={{ display: "inline", verticalAlign: "middle", marginRight: "6px" }} />Drive reassignment request</h2>
          </div>
          <ul className="decline-alert-list">
            {pendingIncomingReassignments.map((request) => {
              const requestingName = reassignmentProfileById.get(request.requested_by)?.full_name ?? "A parent";
              const requestingFirst = requestingName.split(" ")[0];
              let tripInfo: { label: string; date: string } | null = null;
              if (reassignmentSchedule) {
                for (const trip of reassignmentSchedule.trips) {
                  const rosters = reassignmentSchedule.rostersByTrip.get(trip.id);
                  if (!rosters) continue;
                  const entry = rosters.find((r) => r.driverAssignment.id === request.assignment_id);
                  if (entry) {
                    const dirLabel = trip.direction === "morning" ? "Morning" : "Afternoon";
                    tripInfo = { label: dirLabel, date: trip.service_date };
                    break;
                  }
                }
              }
              return (
                <li key={request.id}>
                  <div className="decline-alert-trip">
                    <strong>{tripInfo ? `${tripInfo.label} · ${tripInfo.date}` : "A drive"}</strong>
                    <span className="decline-alert-children">
                      {requestingFirst} requested you take over this drive
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
                    <button
                      className="primary-button"
                      data-testid={`reassignment-accept-${request.id}`}
                      disabled={reassignmentWorking}
                      onClick={() => onAcceptReassignment(request.id)}
                      type="button"
                    >
                      Accept
                    </button>
                    <button
                      className="secondary-button"
                      data-testid={`reassignment-decline-${request.id}`}
                      disabled={reassignmentWorking}
                      onClick={() => onDeclineReassignment(request.id)}
                      type="button"
                    >
                      Decline
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {(() => {
        const upcomingAssignments = sortedActiveAssignments.filter(
          (entry) => entry.trip.service_date > todayDate,
        );
        if (noAssignments || (upcomingAssignments.length === 0 && allConfirmed)) return null;
        return (
        <section className="assignment-section" aria-labelledby="assignment-heading">
          <div className="home-section-header">
            <h2 id="assignment-heading">{allConfirmed ? "Upcoming drives" : "Upcoming drives — confirm by deadline"}</h2>
          </div>
          {upcomingAssignments.length > 0 ? (
          <div className="assignment-list">
            {upcomingAssignments.map((entry) => {
              const roster = homeSchedule?.rostersByTrip.get(entry.trip.id)?.find(
                r => r.driverAssignment.id === entry.assignment.id,
              );
              if (!roster) {
                return (
                  <div className="assignment-row-wrapper" key={entry.assignment.id}>
                    <AssignmentRow
                      trip={entry.trip}
                      vehicle={entry.vehicle}
                      riderCount={entry.children.length}
                      status={entry.assignment.status}
                      onClick={() => onOpenDrive(entry.assignment.id)}
                    />
                    {entry.assignment.status === "confirmed" ? (
                      <button
                        className="cancel-drive-link"
                        data-testid={`cancel-drive-${entry.assignment.id}`}
                        onClick={() => setCancelingId(entry.assignment.id)}
                      >
                        Can't make this drive
                      </button>
                    ) : null}
                  </div>
                );
              }
              return (
                <DriveCard
                  key={entry.assignment.id}
                  trip={entry.trip}
                  roster={roster}
                  myAssignment={entry}
                  householdChildren={householdChildren}
                  isToday={false}
                  isUserDriving={true}
                  cancelledRideKeys={cancelledRides}
                  cancellingRideKey={cancellingRideKey}
                  cancelingId={cancelingId}
                  working={working}
                  rideWorking={rideWorking}
                  onOpenDrive={onOpenDrive}
                  onCancelDrive={onCancelDrive}
                  onCancelRide={onCancelRide}
                  setCancelingId={setCancelingId}
                  setCancellingRideKey={setCancellingRideKey}
                  setRideWorking={setRideWorking}
                  setCancelledRides={setCancelledRides}
                  homeScheduleVersionId={homeSchedule?.version.id ?? null}
                  homeScheduleVersionGroupId={homeSchedule?.version.group_id ?? null}
                  onAddRideBack={onAddRideBack}
                  driveStatuses={driveStatuses.get(roster.driverAssignment.id) ?? []}
                  timezone={timezone}
                  onSetDriverOnMyWay={() => onSetDriverOnMyWay(roster.driverAssignment.id)}
                  onSetRiderReady={(childId) => onSetRiderReady(roster.driverAssignment.id, childId)}
                  onClearDriveStatus={(childId) => onClearDriveStatus(roster.driverAssignment.id, childId)}
                />
              );
            })}
          </div>
          ) : null}
          {!allConfirmed ? (
            <>
              {tentative.length > 0 ? (
                <button className="primary-button" data-testid="confirm-drives" disabled={working} onClick={() => setConfirmAllOpen(true)}>
                  <CheckIcon width="19" height="19" /> Confirm all drives
                </button>
              ) : null}
              {confirmAllOpen ? (
                <div className="confirm-code-block" data-testid="confirm-all-dialog">
                  <p className="confirm-code-warning">You're committing to drive for all {tentative.length} trip{tentative.length !== 1 ? "s" : ""}. Please verify each one.</p>
                  <ul className="confirm-all-list">
                    {tentative.map((entry) => (
                      <li key={entry.assignment.id}>
                        <strong>{tripLabel(entry.trip)}</strong>
                        <small>{entry.vehicle.label} · {entry.children.length} rider{entry.children.length !== 1 ? "s" : ""}</small>
                      </li>
                    ))}
                  </ul>
                  <div className="confirm-code-actions">
                    <button className="primary-button" disabled={working} onClick={() => { onConfirmAll(); setConfirmAllOpen(false); }}>
                      {working ? "Confirming…" : "Yes, confirm all"}
                    </button>
                    <button className="text-button" disabled={working} onClick={() => setConfirmAllOpen(false)}>Cancel</button>
                  </div>
                </div>
              ) : null}
              <button className="text-button" onClick={onReview}>Review individually</button>
            </>
          ) : null}
         </section>
        );
      })()}

      {hasReacceptable ? (
        <section className="assignment-section" aria-labelledby="reaccept-heading">
          <div className="home-section-header">
            <h2 id="reaccept-heading">Cancelled or missed drives</h2>
          </div>
          <div className="assignment-list">
            {reacceptableAssignments.map((entry) => {
              const status = entry.assignment.status;
              return (
                <div className="detail-card" key={entry.assignment.id}>
                  <AssignmentRow
                    trip={entry.trip}
                    vehicle={entry.vehicle}
                    riderCount={entry.children.length}
                    status={status}
                  />
                  <div className="declined-notice"><Cross2Icon /><span>
                    <strong>{status === "expired" ? "Confirmation deadline passed" : status === "released" ? "Another driver took this drive" : "You cancelled this drive"}</strong>
                    <small>{status === "expired" ? "Re-accept to confirm you can drive." : status === "released" ? "Re-accept to take it back." : "Re-accept if you can still drive."}</small>
                  </span></div>
                  <button
                    className="primary-button"
                    data-testid={`reaccept-${entry.assignment.id}`}
                    disabled={working}
                    onClick={() => onReaccept(entry.assignment.id)}
                  >
                    <CheckIcon width="18" height="18" /> Re-accept this drive
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {schedulePublished ? (
        <button className="coverage-alert" onClick={onCoverage} data-testid="coverage-alert">
          <span><ExclamationTriangleIcon width="20" height="20" /></span>
          <span><strong>View this week's schedule</strong><small>See who's driving each day</small></span>
          <ChevronRightIcon />
        </button>
      ) : null}

      {canOfferCustomDrive && onOfferCustomDrive ? (
        schedulePublished ? (
          <button className="coverage-alert coverage-alert--muted" onClick={onOfferCustomDrive} data-testid="offer-custom-drive">
            <span><ClockIcon width="20" height="20" /></span>
            <span><strong>Offer an extra drive</strong><small>A one-off pickup at a custom time — other families can add their kids</small></span>
            <ChevronRightIcon />
          </button>
        ) : (
          <button className="coverage-alert coverage-alert--muted" disabled data-testid="offer-custom-drive-locked" aria-disabled="true">
            <span><ClockIcon width="20" height="20" /></span>
            <span><strong>Offer an extra drive</strong><small>Opens Sunday evening, once the weekly schedule is published</small></span>
          </button>
        )
      ) : null}

      <button className="coverage-alert coverage-alert--muted" onClick={onDirectory} data-testid="directory-link">
        <span><AvatarIcon width="20" height="20" /></span>
        <span><strong>Parent directory</strong><small>Phone and email for everyone in your carpool</small></span>
        <ChevronRightIcon />
      </button>

      <button className="coverage-alert coverage-alert--muted" onClick={onFaq} data-testid="faq-link">
        <span><QuestionMarkCircledIcon width="20" height="20" /></span>
        <span><strong>FAQ</strong><small>How the carpool works</small></span>
        <ChevronRightIcon />
      </button>
    </div>
  );
}

function ReviewScreen({
  myAssignments,
  repository,
  onResponded,
  onBack,
  onDeclined,
  onAssignmentStatusChange,
  timezone,
}: {
  myAssignments: MyDriverAssignment[];
  repository: CarpoolRepository;
  onResponded: () => Promise<void>;
  onBack: () => void;
  onDeclined: (assignmentId: string) => void;
  onAssignmentStatusChange: (assignmentId: string, status: AssignmentStatus) => void;
  timezone: string;
}) {
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [decliningId, setDecliningId] = useState<string | null>(null);
  const [declineReason, setDeclineReason] = useState("");

  const respond = async (assignmentId: string, response: "confirmed" | "declined", reason?: string) => {
    setWorking(assignmentId);
    setError(null);
    try {
      const priorStatus = myAssignments.find((a) => a.assignment.id === assignmentId)?.assignment.status;
      await repository.respondToDriverAssignment(assignmentId, response, reason);
      onAssignmentStatusChange(assignmentId, response === "confirmed" ? "confirmed" : "declined");
      setDecliningId(null);
      setDeclineReason("");
      await onResponded();
      if (response === "confirmed") {
        void repository.sendPushNotification(assignmentId, null, "drive_confirmed");
        if (priorStatus === "declined" || priorStatus === "expired" || priorStatus === "released") {
          void repository.sendPushNotification(assignmentId, null, "volunteered");
        }
      }
      if (response === "declined") {
        void repository.sendPushNotification(assignmentId, null, "drive_cancelled");
        onDeclined(assignmentId);
      }
    } catch (nextError) {
      setError(readableError(nextError));
    } finally {
      setWorking(null);
    }
  };

  return (
    <div className="screen-content detail-screen" data-testid="review-screen">
      <header className="subpage-header">
        <button onClick={onBack} aria-label="Back to home"><Cross2Icon /></button>
        <div><span className="eyebrow">Confirmation</span><h1>Review your drives</h1></div>
      </header>
      <p className="detail-intro">Confirm each assignment only if the date, direction, vehicle, and seat count are correct. You can change your response.</p>
      {error ? <div className="auth-error" role="alert">{error}</div> : null}

      {myAssignments.length === 0 ? (
        <p className="helper-copy">No assignments to review.</p>
      ) : null}

      {myAssignments.map((entry) => {
        const dateInfo = formatTripDate(entry.trip.service_date);
        const period = entry.trip.direction === "morning" ? "Morning" : `Afternoon · ${formatMeetingTime(entry.trip.meeting_time)}`;
        const status = entry.assignment.status;
        const isDeclining = decliningId === entry.assignment.id;
        const roster = entry.children.length > 0
          ? entry.children.map((c) => `${c.first_name} ${c.last_name}`).join(" · ")
          : "No riders assigned";

        return (
          <div className="detail-card" key={entry.assignment.id}>
            <AssignmentRow
              trip={entry.trip}
              vehicle={entry.vehicle}
              riderCount={entry.children.length}
              status={status}
            />
            <div className="roster">
              <span>Passenger roster</span>
              <strong>{roster}</strong>
              <small>Meet at {formatMeetingTime(entry.trip.meeting_time)} · {entry.trip.origin} → {entry.trip.destination}</small>
            </div>
{status === "tentative" ? (
              isDeclining ? (
                <div className="decline-form" data-testid="decline-form">
                  <label className="auth-field">
                    <span>Reason (optional)</span>
                    <KeyboardInput
                      value={declineReason}
                      onChange={(event) => setDeclineReason(event.target.value)}
                      placeholder="Help your admin find a replacement"
                      autoComplete="off"
                    />
                  </label>
                  <button className="decline-button" disabled={working === entry.assignment.id} onClick={() => void respond(entry.assignment.id, "declined", declineReason)}>
                    {working === entry.assignment.id ? "Declining…" : "Confirm decline"}
                  </button>
                  <button className="text-button" onClick={() => { setDecliningId(null); setDeclineReason(""); }}>Cancel</button>
                </div>
              ) : (
                <>
                  <button className="primary-button" disabled={working === entry.assignment.id} onClick={() => void respond(entry.assignment.id, "confirmed")}>
                    <CheckIcon /> Confirm this drive
                  </button>
                  <button className="decline-button" disabled={working === entry.assignment.id} onClick={() => setDecliningId(entry.assignment.id)}>
                    I can't make this one
                  </button>
                </>
              )
            ) : status === "confirmed" ? (
              <>
                <div className="success-notice"><CheckCircledIcon /><span><strong>Confirmed</strong><small>{dateInfo.full} · {period}</small></span></div>
                {isDeclining ? (
                  <div className="decline-form" data-testid="decline-form">
                    <label className="auth-field">
                      <span>Reason (optional)</span>
                      <KeyboardInput
                        value={declineReason}
                        onChange={(event) => setDeclineReason(event.target.value)}
                        placeholder="Help your admin find a replacement"
                        autoComplete="off"
                      />
                    </label>
                    <button className="decline-button" disabled={working === entry.assignment.id} onClick={() => void respond(entry.assignment.id, "declined", declineReason)}>
                      {working === entry.assignment.id ? "Declining…" : "Confirm decline"}
                    </button>
                    <button className="text-button" onClick={() => { setDecliningId(null); setDeclineReason(""); }}>Cancel</button>
                  </div>
                ) : (
                  <button className="decline-button" disabled={working === entry.assignment.id} onClick={() => setDecliningId(entry.assignment.id)}>
                    I can't make this one
                  </button>
                )}
              </>
            ) : status === "declined" || status === "expired" ? (
              <>
                <div className="declined-notice"><Cross2Icon /><span><strong>{status === "expired" ? "Expired" : "Declined"}</strong><small>{status === "expired" ? "Confirmation deadline passed — re-accept to confirm." : "This drive has been released."}</small></span></div>
                <button className="primary-button" disabled={working === entry.assignment.id} onClick={() => void respond(entry.assignment.id, "confirmed")}>
                  <CheckIcon /> Re-accept this drive
                </button>
              </>
            ) : (
              <>
                <div className="declined-notice"><Cross2Icon /><span><strong>Reassigned</strong><small>Another driver has taken this drive.</small></span></div>
</>
            )}
                </div>
        );
      })}
    </div>
  );
}

function PlanScreen({
  week,
  weekLoading,
  weekError,
  checkin,
  checkinDetails,
  checkinLoading,
  checkinError,
  setup,
  repository,
  driverProfileId,
  groupId,
  onReloadCheckin,
  onReloadWeek,
  isCoordinator,
  onCreateWeek,
  avatarUrl,
  onAccount,
  allWeeks,
  selectedWeekId,
  onSelectWeek,
  weekPublished,
  weekStarted,
}: {
  week: WeekWithTrips | null;
  weekLoading: boolean;
  weekError: string | null;
  checkin: Tables<"weekly_checkins"> | null;
  checkinDetails: CheckinDetails | null;
  checkinLoading: boolean;
  checkinError: string | null;
  setup: HouseholdSetup | null;
  repository: CarpoolRepository;
  driverProfileId: string;
  groupId: string;
  onReloadCheckin: () => Promise<void>;
  onReloadWeek: () => void;
  isCoordinator: boolean;
  onCreateWeek: () => void;
  avatarUrl: string | null;
  onAccount: () => void;
  allWeeks: Tables<"weeks">[];
  selectedWeekId: string | null;
  onSelectWeek: (weekId: string | null) => void;
  weekPublished: boolean;
  weekStarted: boolean;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pendingDrive, setPendingDrive] = useState<Record<string, DrivePreference>>({});
  const [coParentUpdate, setCoParentUpdate] = useState<string | null>(null);

  const submitted = checkin?.status === "submitted";
  const rideLocked = submitted || weekPublished || weekStarted;
  const driveLocked = weekPublished || weekStarted;
  const children = setup?.children ?? [];
  const myVehicle = resolveDriverVehicle(setup?.vehicles ?? [], driverProfileId);

  const planHeading = (() => {
    if (!week) return "Plan ahead";
    const todayStr = todayInTimezone();
    const startsOn = week.week.starts_on;
    if (startsOn > todayStr) return "Plan ahead";
    return "Reviewing check-in";
  })();

  const currentIdx = allWeeks.findIndex((w) => w.id === (selectedWeekId ?? week?.week.id));
  const hasPrev = currentIdx >= 0 && currentIdx < allWeeks.length - 1;
  const hasNext = currentIdx > 0;
  const showNav = allWeeks.length > 1;
  const showReset = selectedWeekId !== null;
  const weekNavigation = showNav ? (
    <div className="week-nav" data-testid="plan-week-nav">
      <button className="week-nav-btn" disabled={!hasPrev} onClick={() => { if (hasPrev) onSelectWeek(allWeeks[currentIdx + 1].id); }}>
        <ChevronLeftIcon /> Earlier
      </button>
      {showReset ? (
        <button className="week-nav-btn week-nav-btn--reset" data-testid="plan-week-reset" onClick={() => onSelectWeek(null)}>
          Current
        </button>
      ) : null}
      <button className="week-nav-btn" disabled={!hasNext} onClick={() => { if (hasNext) onSelectWeek(allWeeks[currentIdx - 1].id); }}>
        Later <ChevronRightIcon />
      </button>
    </div>
  ) : null;

  // Realtime: subscribe to checkin changes so co-parents see each other's edits
  useEffect(() => {
    if (!checkin) return;
    const client = getSupabaseClient();
    const channel = client
      .channel(`checkin:${checkin.id}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "weekly_checkins", filter: `id=eq.${checkin.id}` },
        () => {
          void onReloadCheckin();
          setCoParentUpdate("Updated just now");
          setTimeout(() => setCoParentUpdate(null), 3000);
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ride_requests", filter: `checkin_id=eq.${checkin.id}` },
        () => void onReloadCheckin(),
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "driver_availability", filter: `checkin_id=eq.${checkin.id}` },
        () => void onReloadCheckin(),
      )
      .subscribe();

    return () => { client.removeChannel(channel); };
  }, [checkin?.id, onReloadCheckin]);

  if (weekLoading) {
    return (
      <div className="screen-content plan-screen" data-testid="plan-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Next Week</span>
          <h1>{planHeading}</h1>
        </header>
        <p className="helper-copy">Loading the next plannable week…</p>
      </div>
    );
  }

  if (weekError) {
    return (
      <div className="screen-content plan-screen" data-testid="plan-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Next Week</span>
          <h1>{planHeading}</h1>
        </header>
        <div className="auth-error" role="alert">{weekError}</div>
        <button className="primary-button" data-testid="retry-load-week" onClick={onReloadWeek}>Try again</button>
      </div>
    );
  }

  if (!week) {
    return (
      <div className="screen-content plan-screen" data-testid="plan-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Next Week</span>
          <h1>{planHeading}</h1>
        </header>
        <div className="empty-state">
          <p>No upcoming week has been created yet.</p>
          {isCoordinator ? (
            <button className="primary-button" data-testid="create-week-plan" onClick={onCreateWeek}>
              Create next week
            </button>
          ) : (
            <p className="helper-copy">An admin needs to create the week first. Check back soon.</p>
          )}
        </div>
      </div>
    );
  }

  if (week.trips.length === 0) {
    return (
      <div className="screen-content plan-screen" data-testid="plan-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Next Week</span>
          <h1>{planHeading}</h1>
          <p>{weekLabel(week.week.starts_on)}</p>
        </header>
        {weekNavigation}
        <div className="empty-state" data-testid="plan-no-trips">
          <p><strong>No carpool trips this week</strong></p>
          <p className="helper-copy">No check-in is needed. Use Later to view a future week.</p>
        </div>
      </div>
    );
  }

  if (checkinError) {
    return (
      <div className="screen-content plan-screen" data-testid="plan-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Next Week</span>
          <h1>{planHeading}</h1>
          <p>{weekLabel(week.week.starts_on)}</p>
        </header>
        <div className="auth-error" role="alert">Couldn't load your check-in: {checkinError}</div>
        <button className="primary-button" onClick={() => void onReloadCheckin()}>Try again</button>
      </div>
    );
  }

  if (children.length === 0) {
    return (
      <div className="screen-content plan-screen" data-testid="plan-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Next Week</span>
          <h1>{planHeading}</h1>
          <p>{weekLabel(week.week.starts_on)}</p>
        </header>
        <div className="empty-state">
          <p>Add your children in your account first, then come back to plan the week.</p>
        </div>
      </div>
    );
  }

  const tripsByDate = new Map<string, Tables<"trips">[]>();
  for (const trip of week.trips) {
    const existing = tripsByDate.get(trip.service_date) ?? [];
    existing.push(trip);
    tripsByDate.set(trip.service_date, existing);
  }
  const sortedDates = [...tripsByDate.keys()].sort();

  const rideMap = new Map<string, boolean>();
  for (const req of checkinDetails?.rideRequests ?? []) {
    rideMap.set(`${req.trip_id}:${req.child_id}`, req.needs_ride);
  }

  const prefMap = new Map<string, "specific" | "either">();
  for (const req of checkinDetails?.rideRequests ?? []) {
    prefMap.set(`${req.trip_id}:${req.child_id}`, req.preference);
  }

  const driveMap = new Map<string, DrivePreference>();
  for (const avail of checkinDetails?.driverAvailability ?? []) {
    if (avail.driver_profile_id === driverProfileId) {
      driveMap.set(avail.trip_id, avail.preference);
    }
  }

  const toggleRide = async (tripId: string, childId: string) => {
    if (rideLocked || !checkin) return;
    const key = `${tripId}:${childId}`;
    const current = rideMap.get(key) ?? false;
    try {
      await repository.upsertRideRequest(checkin.id, tripId, childId, !current, groupId);
      onReloadCheckin();
    } catch (error) {
      setSubmitError(readableError(error));
    }
  };

  type PmChoice = "none" | "pm_early" | "pm_late" | "pm_either";

  const setAfternoonRide = async (
    childId: string,
    choice: PmChoice,
    earlyTrip: Tables<"trips">,
    lateTrip: Tables<"trips">,
  ) => {
    if (rideLocked || !checkin) return;
    try {
      if (choice === "pm_early") {
        await repository.upsertRideRequest(checkin.id, earlyTrip.id, childId, true, groupId, "specific");
        await repository.upsertRideRequest(checkin.id, lateTrip.id, childId, false, groupId, "specific");
      } else if (choice === "pm_late") {
        await repository.upsertRideRequest(checkin.id, earlyTrip.id, childId, false, groupId, "specific");
        await repository.upsertRideRequest(checkin.id, lateTrip.id, childId, true, groupId, "specific");
      } else if (choice === "pm_either") {
        await repository.upsertRideRequest(checkin.id, earlyTrip.id, childId, true, groupId, "either");
        await repository.upsertRideRequest(checkin.id, lateTrip.id, childId, true, groupId, "either");
      } else {
        await repository.upsertRideRequest(checkin.id, earlyTrip.id, childId, false, groupId, "specific");
        await repository.upsertRideRequest(checkin.id, lateTrip.id, childId, false, groupId, "specific");
      }
      onReloadCheckin();
    } catch (error) {
      setSubmitError(readableError(error));
    }
  };

  const setDrivePreference = async (tripId: string, pref: DrivePreference) => {
    if (driveLocked || !checkin) return;
    if (pref !== "cannot" && !myVehicle) {
      setSubmitError("Add a vehicle in your account before volunteering to drive.");
      return;
    }
    setPendingDrive((prev) => ({ ...prev, [tripId]: pref }));
    try {
      await repository.upsertDriverAvailability(
        checkin.id, tripId, driverProfileId,
        myVehicle?.id ?? null, pref, groupId,
      );
      await onReloadCheckin();
    } catch (error) {
      setSubmitError(readableError(error));
    } finally {
      setPendingDrive((prev) => {
        const next = { ...prev };
        delete next[tripId];
        return next;
      });
    }
  };

  const submit = async () => {
    if (!checkin) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await repository.submitCheckin(checkin.id);
      onReloadCheckin();
    } catch (error) {
      setSubmitError(readableError(error));
    } finally {
      setSubmitting(false);
    }
  };

  const reopen = async () => {
    if (!checkin) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await repository.reopenCheckin(checkin.id);
      onReloadCheckin();
    } catch (error) {
      setSubmitError(readableError(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="screen-content plan-screen" data-testid="plan-screen">
      <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
      <header className="page-title">
        <span className="eyebrow">Next Week</span>
        <h1>{planHeading}</h1>
        <p>{weekLabel(week.week.starts_on)}</p>
      </header>

      {weekNavigation}

      {coParentUpdate ? (
        <div className="coparent-toast" data-testid="coparent-update">{coParentUpdate}</div>
      ) : null}

      {weekPublished && !submitted && checkin ? (
        <div className="success-banner">
          <LockClosedIcon width="24" height="24" />
          <span><strong>Check-in missed</strong><small>Your check-in wasn't submitted before the schedule was published. Contact the coordinator if you need changes.</small></span>
        </div>
      ) : weekPublished ? (
        <div className="success-banner">
          <LockClosedIcon width="24" height="24" />
          <span><strong>Check-in locked</strong><small>This week's schedule has been published.</small></span>
        </div>
      ) : weekStarted ? (
        <div className="success-banner">
          <LockClosedIcon width="24" height="24" />
          <span><strong>Check-in locked</strong><small>This week has already started.</small></span>
        </div>
      ) : submitted ? (
        <div className="success-banner">
          <CheckCircledIcon width="24" height="24" />
          <span><strong>Week submitted</strong><small>Ride needs are locked. You can still edit your driving below. Reopen to change ride needs.</small></span>
        </div>
      ) : null}

      {!rideLocked ? (
        <div className="checkin-nudge" data-testid="checkin-nudge">
          <strong>One parent needs to submit</strong>
          <span>Review ride needs and driving, then tap Submit. The coordinator builds the schedule from submitted check-ins.</span>
        </div>
      ) : null}

      {!driveLocked ? (
        <div className="checkin-info">
          <strong>How check-in works</strong>
          <span>Both parents can edit ride needs for the kids. Driving availability is per-parent — each parent sets their own. One parent submits for the household.</span>
        </div>
      ) : null}

      {submitError ? <div className="auth-error" role="alert">{submitError}</div> : null}

      {!rideLocked ? (
        <div className="checkin-summary">
          <span><strong>{[...rideMap.values()].filter(Boolean).length}</strong> rides needed</span>
          <span><strong>{[...driveMap.values()].filter((p) => p !== "cannot").length}</strong> trips you can drive</span>
        </div>
      ) : null}

      {!rideLocked ? (
        children.map((child) => {
          const childRides = week.trips.filter((t) => rideMap.get(`${t.id}:${child.id}`)).length;
          if (childRides > 0) return null;
          return (
            <div className="checkin-empty-prompt" key={`empty-${child.id}`}>
              <span>No rides requested for {child.first_name} this week. Do they need any?</span>
            </div>
          );
        })
      ) : null}

      {sortedDates.map((serviceDate) => {
        const dateTrips = tripsByDate.get(serviceDate) ?? [];
        const dateInfo = formatTripDate(serviceDate);
        const morningTrip = dateTrips.find((trip) => trip.slot === "am");
        const pmEarlyTrip = dateTrips.find((trip) => trip.slot === "pm_early");
        const pmLateTrip = dateTrips.find((trip) => trip.slot === "pm_late");
        const singleAfternoonTrip = !pmEarlyTrip ? pmLateTrip : null;

        const renderDriveSegments = (trip: Tables<"trips">, label: string) => {
          return (
            <div
              className="drive-segments"
              role="group"
              aria-label={`Your driving for ${label}`}
            >
              {(["prefer", "can", "cannot"] as const).map((pref) => {
                const currentPref = pendingDrive[trip.id] ?? driveMap.get(trip.id) ?? "cannot";
                const active = currentPref === pref;
                const busy = pendingDrive[trip.id] !== undefined;
                return (
                  <button
                    key={pref}
                    className={`drive-segment drive-segment--${pref}${active ? " drive-segment--active" : ""}`}
                    disabled={driveLocked || busy}
                    onClick={() => void setDrivePreference(trip.id, pref)}
                    aria-pressed={active}
                    aria-label={preferenceLabel(pref)}
                    type="button"
                  >
                    {pref === "prefer" ? "Prefer" : pref === "can" ? "Can" : "Can't"}
                  </button>
                );
              })}
            </div>
          );
        };

        const renderTrip = (trip: Tables<"trips"> | undefined, direction: "morning" | "afternoon") => {
          if (!trip) return null;
          const PeriodIcon = direction === "morning" ? SunIcon : MoonIcon;
          return (
            <div className="checkin-trip" key={trip.id}>
              <div className="checkin-trip-header">
                <PeriodIcon width="16" height="16" />
                <span>{direction === "morning" ? "Morning" : "Afternoon"}</span>
                <small>{formatMeetingTime(trip.meeting_time)} · {trip.origin} → {trip.destination}</small>
              </div>

              <div className="checkin-section">
                <span className="checkin-section-label">Rides needed</span>
                <p className="checkin-section-caption">Tap each child who needs a ride.</p>
                <div className="checkin-rides">
                  {children.map((child) => {
                    const key = `${trip.id}:${child.id}`;
                    const riding = rideMap.get(key) ?? false;
                    return (
                      <button
                        key={child.id}
                        className={riding ? "ride-pill ride-pill--on" : "ride-pill"}
                        disabled={rideLocked}
                        onClick={() => void toggleRide(trip.id, child.id)}
                        aria-pressed={riding}
                        aria-label={`${child.first_name} ${riding ? "needs a ride" : "does not need a ride"}`}
                        type="button"
                      >
                        <span>{child.first_name}</span>
                        <small>{riding ? "Needs ride" : "No ride"}</small>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="checkin-section">
                <span className="checkin-section-label">Your driving</span>
                {submitted && !driveLocked ? <small className="drive-editable-note">Editable — adjust anytime before the week starts</small> : null}
                {renderDriveSegments(trip, direction === "morning" ? "morning" : "afternoon")}
              </div>
            </div>
          );
        };

        const renderAfternoonPicker = (earlyTrip: Tables<"trips">, lateTrip: Tables<"trips">) => {
          const earlyLabel = formatMeetingTime(earlyTrip.meeting_time);
          const lateLabel = formatMeetingTime(lateTrip.meeting_time);
          const pmOptions: { value: PmChoice; label: string }[] = [
            { value: "pm_early", label: earlyLabel },
            { value: "pm_late", label: lateLabel },
            { value: "pm_either", label: "Either" },
            { value: "none", label: "No ride" },
          ];
          return (
            <div className="checkin-trip" key={`${earlyTrip.id}-${lateTrip.id}`}>
              <div className="checkin-trip-header">
                <MoonIcon width="16" height="16" />
                <span>Afternoon</span>
                <small>{earlyLabel} or {lateLabel} · {earlyTrip.origin} → {earlyTrip.destination}</small>
              </div>

              <div className="checkin-section">
                <span className="checkin-section-label">Rides needed</span>
                <p className="checkin-section-caption">Pick a time for each child.</p>
                <div className="checkin-rides checkin-rides--pm">
                  {children.map((child) => {
                    const earlyKey = `${earlyTrip.id}:${child.id}`;
                    const lateKey = `${lateTrip.id}:${child.id}`;
                    const earlyRiding = rideMap.get(earlyKey) ?? false;
                    const lateRiding = rideMap.get(lateKey) ?? false;
                    const earlyPref = prefMap.get(earlyKey) ?? "specific";
                    let pmState: PmChoice;
                    if (earlyRiding && lateRiding && earlyPref === "either") pmState = "pm_either";
                    else if (earlyRiding && !lateRiding) pmState = "pm_early";
                    else if (!earlyRiding && lateRiding) pmState = "pm_late";
                    else pmState = "none";
                    return (
                      <div className="checkin-afternoon-child" key={child.id}>
                        <span className="checkin-afternoon-name">{child.first_name}</span>
                        <div className="checkin-pm-segments" role="group" aria-label={`${child.first_name} afternoon`}>
                          {pmOptions.map((opt) => (
                            <button
                              key={opt.value}
                              className={`ride-pm-segment${pmState === opt.value ? " ride-pm-segment--active" : ""}`}
                              disabled={rideLocked}
                              onClick={() => void setAfternoonRide(child.id, opt.value, earlyTrip, lateTrip)}
                              aria-pressed={pmState === opt.value}
                              type="button"
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="checkin-section">
                <span className="checkin-section-label">Your driving · {earlyLabel}</span>
                {renderDriveSegments(earlyTrip, "early afternoon")}
              </div>
              <div className="checkin-section">
                <span className="checkin-section-label">Your driving · {lateLabel}</span>
                {renderDriveSegments(lateTrip, "late afternoon")}
              </div>
            </div>
          );
        };

        return (
          <section className="checkin-day" key={serviceDate}>
            <div className="checkin-day-header">
              <strong>{dateInfo.weekday}</strong>
              <span>{dateInfo.short}</span>
            </div>
            {renderTrip(morningTrip, "morning")}
            {pmEarlyTrip && pmLateTrip
              ? renderAfternoonPicker(pmEarlyTrip, pmLateTrip)
              : renderTrip(singleAfternoonTrip ?? pmEarlyTrip, "afternoon")}
          </section>
        );
      })}

      <div className="vehicle-summary">
        <span><DashboardIcon /></span>
        <span>
          <strong>{myVehicle ? `${myVehicle.label} · ${myVehicle.child_passenger_capacity} seats` : "No vehicle"}</strong>
          <small>{myVehicle ? "Your car when you drive. Includes your children when riding" : "Add one in your account to drive"}</small>
        </span>
      </div>

      {weekPublished || weekStarted ? null : submitted ? (
        <button className="secondary-button" disabled={submitting} onClick={() => void reopen()}>
          {submitting ? "Reopening…" : "Reopen to change ride needs"}
        </button>
      ) : (
        (() => {
          const hasRideRequests = (checkinDetails?.rideRequests ?? []).length > 0;
          const needsRideSelection = children.length > 0 && !hasRideRequests;
          return (
            <button
              className="primary-button"
              data-testid="submit-plan"
              disabled={submitting || checkinLoading || needsRideSelection}
              onClick={() => void submit()}
            >
              {submitting ? "Submitting…" : needsRideSelection ? "Select ride needs first" : "Submit my week"}
            </button>
          );
        })()
      )}
    </div>
  );
}

function WeekScreen({
  week,
  weekLoading,
  weekError,
  schedule,
  scheduleLoading,
  scheduleError,
  isCoordinator,
  onReloadWeek,
  onReloadSchedule,
  weekStartsOn,
  avatarUrl,
  onAccount,
  onOpenDrive,
  onCheckIn,
  todayDate,
}: {
  week: WeekWithTrips | null;
  weekLoading: boolean;
  weekError: string | null;
  schedule: ScheduleVersionWithRosters | null;
  scheduleLoading: boolean;
  scheduleError: string | null;
  isCoordinator: boolean;
  onReloadWeek: () => void;
  onReloadSchedule: () => void;
  weekStartsOn: string | null;
  avatarUrl: string | null;
  onAccount: () => void;
  onOpenDrive: (assignmentId: string) => void;
  onCheckIn: () => void;
  todayDate: string;
}) {
  const weekHeading = weekStartsOn ? weekLabel(weekStartsOn) : "This week";
  if (weekLoading) {
    return (
      <div className="screen-content week-screen" data-testid="week-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">This Week</span>
          <h1>{weekHeading}</h1>
        </header>
        <p className="helper-copy">Loading…</p>
      </div>
    );
  }

  if (weekError) {
    return (
      <div className="screen-content week-screen" data-testid="week-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">This Week</span>
          <h1>{weekHeading}</h1>
        </header>
        <div className="auth-error" role="alert">{weekError}</div>
        <button className="primary-button" data-testid="retry-load-week" onClick={onReloadWeek}>Try again</button>
      </div>
    );
  }

  if (!week) {
    return (
      <div className="screen-content week-screen" data-testid="week-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">This Week</span>
          <h1>{weekHeading}</h1>
        </header>
        <div className="empty-state">
          <p>No upcoming week has been created yet.</p>
          {isCoordinator ? (
            <p className="helper-copy">Create a new week from the Status tab.</p>
          ) : (
            <p className="helper-copy">An admin needs to create the week first. Check back soon.</p>
          )}
        </div>
      </div>
    );
  }

  if (week.trips.length === 0) {
    return (
      <div className="screen-content week-screen" data-testid="week-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">This Week</span>
          <h1>{weekHeading}</h1>
        </header>
        <div className="empty-state" data-testid="week-no-trips">
          <p><strong>No carpool trips this week</strong></p>
          <p className="helper-copy">There is no roster to publish for this week.</p>
        </div>
      </div>
    );
  }

  // Saturday gate: show "check in for next week" instead of last week's roster.
  // The upcoming week's draft isn't available yet (generated Sat ~3 PM Pacific)
  // and even after generation it's not useful to show on the "This Week" tab —
  // parents should check in first, then see the schedule on Sunday.
  const todayDow = new Date(todayDate + "T00:00:00").getDay();
  const isSaturday = todayDow === 6;
  if (isSaturday) {
    return (
      <div className="screen-content week-screen" data-testid="week-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">This Week</span>
          <h1>{weekHeading}</h1>
        </header>
        <div className="empty-state" data-testid="saturday-checkin-notice">
          <p><strong>It's Saturday — check in for next week.</strong></p>
          <p className="helper-copy">Next week's schedule will be available Sunday. Tap below to submit your check-in for the upcoming week.</p>
          <button className="primary-button" onClick={onCheckIn}>Go to Next Week</button>
        </div>
      </div>
    );
  }

  const startDate = formatTripDate(week.week.starts_on);
  const lastTripDate = week.trips[week.trips.length - 1]?.service_date ?? week.week.starts_on;
  const endDate = formatTripDate(lastTripDate);

  // Build the full Mon–Fri list for this week so no-school days (which have no
  // trips) still render as calendar rows, even before a schedule is generated.
  const weekStart = new Date(week.week.starts_on + "T00:00:00");
  const weekdays: string[] = [];
  for (let offset = 0; offset < 5; offset++) {
    const d = new Date(weekStart);
    d.setDate(d.getDate() + offset);
    weekdays.push(dateInTimezone(d));
  }

  const renderWeekDate = (dateInfo: ReturnType<typeof formatTripDate>, isToday: boolean) => (
    <div className={`week-date${isToday ? " week-date--today" : ""}`}>
      {isToday ? <span className="today-chip">Today</span> : null}
      <strong>{dateInfo.weekday}</strong>
      <span>{dateInfo.short}</span>
    </div>
  );

  if (scheduleLoading) {
    return (
      <div className="screen-content week-screen" data-testid="week-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">This Week</span>
          <h1>{startDate.short} – {endDate.short}</h1>
        </header>
        <p className="helper-copy">Loading schedule…</p>
      </div>
    );
  }

  if (scheduleError) {
    return (
      <div className="screen-content week-screen" data-testid="week-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">This Week</span>
          <h1>{startDate.short} – {endDate.short}</h1>
        </header>
        <div className="auth-error" role="alert">{scheduleError}</div>
        <button className="primary-button" data-testid="retry-load-schedule" onClick={onReloadSchedule}>Try again</button>
      </div>
    );
  }

  if (!schedule) {
    return (
      <div className="screen-content week-screen" data-testid="week-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">This Week</span>
          <h1>{startDate.short} – {endDate.short}</h1>
        </header>
        <div className="week-list">
          {weekdays.map((serviceDate) => {
            const dateInfo = formatTripDate(serviceDate);
            const noSchoolReason = getNoSchoolReason(serviceDate);
            const isToday = serviceDate === todayDate;
            if (noSchoolReason && !week.trips.some((trip) => trip.service_date === serviceDate)) {
              return (
                <article className={`week-day week-day--no-school${isToday ? " week-day--today" : ""}`} key={serviceDate} data-testid={`no-school-${serviceDate}`}>
                  {renderWeekDate(dateInfo, isToday)}
                  <div className="leg leg--no-school">
                    <CalendarIcon />
                    <span>
                      <small>No school</small>
                      <strong>{noSchoolReason}</strong>
                    </span>
                  </div>
                </article>
              );
            }
            return (
              <article className={`week-day week-day--pending${isToday ? " week-day--today" : ""}`} key={serviceDate}>
                {renderWeekDate(dateInfo, isToday)}
                <div className="leg leg--pending">
                  <ClockIcon />
                  <span>
                    <small>Schedule not published</small>
                    <strong>Awaiting confirmation</strong>
                  </span>
                </div>
              </article>
            );
          })}
        </div>
        <div className="empty-state">
          <p>No schedule published yet.</p>
          {isCoordinator ? (
            <p className="helper-copy">Generate a draft from the Status tab.</p>
          ) : (
            <p className="helper-copy">No schedule has been published yet. Check back soon.</p>
          )}
        </div>
      </div>
    );
  }

  const tripsByDate = new Map<string, Tables<"trips">[]>();
  for (const trip of week.trips) {
    const existing = tripsByDate.get(trip.service_date) ?? [];
    existing.push(trip);
    tripsByDate.set(trip.service_date, existing);
  }
  // Chronological legs within each day (morning first, then by pickup time)
  // — the DB order returns afternoon-before-morning and sorts slots
  // alphabetically, which rendered a 4:20 custom drive above the 2:10
  // pm_early leg instead of in time order.
  for (const dateTrips of tripsByDate.values()) {
    dateTrips.sort(tripSlotSort);
  }
  const sortedDates = [...tripsByDate.keys()].sort();

  const coveredCount = sortedDates.reduce((count, date) => {
    const dateTrips = tripsByDate.get(date) ?? [];
    for (const trip of dateTrips) {
      const rosters = schedule.rostersByTrip.get(trip.id) ?? [];
      const activeRosters = rosters.filter(
        (r) => r.driverAssignment.status !== "declined" && r.driverAssignment.status !== "released" && r.driverAssignment.status !== "expired",
      );
      if (activeRosters.length > 0) count++;
    }
    return count;
  }, 0);
  const totalTrips = week.trips.length;
  const uncoveredCount = totalTrips - coveredCount;
  const declinedCount = sortedDates.reduce((count, date) => {
    const dateTrips = tripsByDate.get(date) ?? [];
    for (const trip of dateTrips) {
      const rosters = schedule.rostersByTrip.get(trip.id) ?? [];
      count += rosters.filter((r) => r.driverAssignment.status === "declined" || r.driverAssignment.status === "released" || r.driverAssignment.status === "expired").length;
    }
    return count;
  }, 0);

  const isPublished = schedule.version.status === "published";

  const uncoveredRiderTotal = schedule.trips.reduce((count, trip) => {
    return count + (schedule.uncoveredRidersByTrip.get(trip.id) ?? []).length;
  }, 0);

  return (
    <div className="screen-content week-screen" data-testid="week-screen">
      <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
      <header className="page-title">
        <span className="eyebrow">This Week</span>
        <h1>{weekLabel(week.week.starts_on)}</h1>
        {isPublished ? (
          <p>
            <span className="schedule-badge schedule-badge--published">Published</span>
          </p>
        ) : (
          <div className="draft-banner" data-testid="draft-banner">
            <strong>Draft schedule</strong> — subject to change. Will be updated Sunday evening.
          </div>
        )}
      </header>

      <div className="week-status-strip">
        <span><CheckCircledIcon /> {coveredCount} covered</span>
        {uncoveredRiderTotal > 0 ? <span><ExclamationTriangleIcon /> {uncoveredRiderTotal} need{uncoveredRiderTotal !== 1 ? "" : "s"} ride{uncoveredRiderTotal !== 1 ? "s" : ""}</span> : null}
        {declinedCount > 0 ? <span className="week-status-declined"><ExclamationTriangleIcon /> {declinedCount} declined</span> : null}
      </div>

      <div className="week-list">
        {weekdays.map((serviceDate) => {
          const dateTrips = tripsByDate.get(serviceDate) ?? [];
          const dateInfo = formatTripDate(serviceDate);
          const noSchoolReason = getNoSchoolReason(serviceDate);
          const isToday = serviceDate === todayDate;
          if (noSchoolReason && dateTrips.length === 0) {
            return (
              <article className={`week-day week-day--no-school${isToday ? " week-day--today" : ""}`} key={serviceDate} data-testid={`no-school-${serviceDate}`}>
                {renderWeekDate(dateInfo, isToday)}
                <div className="leg leg--no-school">
                  <CalendarIcon />
                  <span>
                    <small>No school</small>
                    <strong>{noSchoolReason}</strong>
                  </span>
                </div>
              </article>
            );
          }
          return (
            <article className={`week-day${isToday ? " week-day--today" : ""}`} key={serviceDate} data-testid={isToday ? "week-day-today" : undefined}>
              {renderWeekDate(dateInfo, isToday)}
              {dateTrips.map((trip) => {
                const rosters = schedule.rostersByTrip.get(trip.id) ?? [];
                const PeriodIcon = trip.direction === "morning" ? SunIcon : MoonIcon;
                const activeRosters = rosters.filter(
                  (r) => r.driverAssignment.status !== "declined" && r.driverAssignment.status !== "released" && r.driverAssignment.status !== "expired",
                );
                const declinedRosters = rosters.filter(
                  (r) => r.driverAssignment.status === "declined" || r.driverAssignment.status === "released" || r.driverAssignment.status === "expired",
                );
                const uncovered = activeRosters.length === 0;
                const legLabel = `${isToday ? "TODAY · " : ""}${dateInfo.weekdayFull} ${trip.direction === "morning" ? "Morning" : `Afternoon · ${formatMeetingTime(trip.meeting_time)}`}`;
                return (
                  <div className={`leg${uncovered ? " leg--alert" : ""}${isToday ? " leg--today" : ""}`} key={trip.id}>
                    <PeriodIcon />
                    <span>
                      <small>{legLabel}</small>
                      <strong>{formatMeetingTime(trip.meeting_time)} · {trip.origin} → {trip.destination}</strong>
                    </span>
                    {uncovered ? (
                      <span className="mini-status mini-status--alert">No drivers</span>
                    ) : (
                      <span className="mini-status mini-status--confirmed">{activeRosters.length} car{activeRosters.length !== 1 ? "s" : ""}</span>
                    )}
                    {!uncovered ? (
                      <div className="trip-rosters">
                        {activeRosters.map((entry) => (
                          <button
                            className={`trip-roster ${entry.driverAssignment.status === "tentative" ? "trip-roster--tentative" : ""}`}
                            key={entry.driverAssignment.id}
                            data-testid={`drive-card-${entry.driverAssignment.id}`}
                            onClick={() => onOpenDrive(entry.driverAssignment.id)}
                          >
                            <div className="roster-driver">
                              <strong>{entry.driverProfile.full_name}</strong>
                              <small>{entry.vehicle.label} · {entry.vehicle.child_passenger_capacity} seats</small>
                            </div>
                            <div className="roster-children">
                              {entry.children.length ? entry.children.map((child) => (
                                <span key={child.id}>{child.first_name} {child.last_name}</span>
                              )) : <span className="roster-empty">No riders assigned</span>}
                            </div>
                            {entry.driverAssignment.status === "tentative" ? (
                              <span className="roster-status roster-status--tentative">Tentative</span>
                            ) : entry.driverAssignment.status === "confirmed" ? (
                              <span className="roster-status roster-status--confirmed">Confirmed</span>
                            ) : null}
                          </button>
                        ))}
                      </div>
                    ) : null}
                    {declinedRosters.length > 0 ? (
                      <div className="trip-rosters trip-rosters--declined">
                        {declinedRosters.map((entry) => (
                          <div className="trip-roster roster--declined" key={entry.driverAssignment.id}>
                            <div className="roster-driver">
                              <strong>{entry.driverProfile.full_name}</strong>
                              <small>{entry.vehicle.label} · {entry.driverAssignment.status === "released" ? "Released" : entry.driverAssignment.status === "expired" ? "Expired" : "Declined"}</small>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {(() => {
                      const uncovered = schedule.uncoveredRidersByTrip.get(trip.id) ?? [];
                      if (uncovered.length === 0) return null;
                      return (
                        <div className="uncovered-riders" data-testid={`uncovered-riders-${trip.id}`}>
                          <small className="uncovered-riders-label">
                            <ExclamationTriangleIcon width="12" height="12" />
                            {uncovered.length} need{uncovered.length !== 1 ? "" : "s"} a ride
                          </small>
                          <div className="uncovered-riders-list">
                            {uncovered.map((child) => (
                              <span key={child.id} className="uncovered-rider-chip">
                                {child.first_name} {child.last_name}
                              </span>
                            ))}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
            </article>
          );
        })}
      </div>
    </div>
  );
}

function CoordinatorScreen({
  week,
  weekLoading,
  weekError,
  overview,
  overviewLoading,
  overviewError,
  isCoordinator,
  onCreateWeek,
  creatingWeek,
  createWeekError,
  onGenerate,
  generating,
  generateError,
  schedule,
  scheduleStatus,
  scheduleGeneratedAt,
  schedulePublishedAt,
  onPublish,
  publishing,
  onReloadWeek,
  onReloadOverview,
  declinedCount,
  uncoveredCount,
  tentativeCount,
  uncoveredRidersByTrip,
  generateWarning,
  avatarUrl,
  onAccount,
  onAssignDriver,
  adminAssignTarget,
  adminRoster,
  adminDeclinedAlerts,
  onManuallyAssign,
  manualAssignWorking,
  manualAssignError,
  onCloseAssignSheet,
  onContactHousehold,
}: {
  week: WeekWithTrips | null;
  weekLoading: boolean;
  weekError: string | null;
  overview: WeekOverview | null;
  overviewLoading: boolean;
  overviewError: string | null;
  isCoordinator: boolean;
  onCreateWeek: () => void;
  creatingWeek: boolean;
  createWeekError: string | null;
  onGenerate: () => void;
  generating: boolean;
  generateError: string | null;
  schedule: ScheduleVersionWithRosters | null;
  scheduleStatus: "draft" | "published" | null;
  scheduleGeneratedAt: string | null;
  schedulePublishedAt: string | null;
  onPublish: () => void;
  publishing: boolean;
  onReloadWeek: () => void;
  onReloadOverview: () => void;
  declinedCount: number;
  uncoveredCount: number;
  tentativeCount: number;
  uncoveredRidersByTrip: Map<string, Tables<"children">[]>;
  generateWarning: string | null;
  avatarUrl: string | null;
  onAccount: () => void;
  onAssignDriver: (tripId: string, versionId: string) => void;
  adminAssignTarget: { tripId: string; versionId: string } | null;
  adminRoster: { children: Tables<"children">[]; vehicles: Tables<"vehicles">[]; profiles: { id: string; full_name: string; avatar_url: string | null }[]; memberships: Tables<"memberships">[] } | null;
  adminDeclinedAlerts: DeclinedDriveAlert[];
  onManuallyAssign: (tripId: string, versionId: string, driverProfileId: string, vehicleId: string) => void;
  manualAssignWorking: boolean;
  manualAssignError: string | null;
  onCloseAssignSheet: () => void;
  onContactHousehold: () => void;
}) {
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);

  if (weekLoading) {
    return (
      <div className="screen-content coordinator-screen" data-testid="coordinator-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Admin</span>
          <h1>Weekly coverage</h1>
        </header>
        <p className="helper-copy">Loading…</p>
      </div>
    );
  }

  if (weekError) {
    return (
      <div className="screen-content coordinator-screen" data-testid="coordinator-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Admin</span>
          <h1>Weekly coverage</h1>
        </header>
        <div className="auth-error" role="alert">{weekError}</div>
        <button className="primary-button" data-testid="retry-load-week" onClick={onReloadWeek}>Try again</button>
      </div>
    );
  }

  if (!week) {
    return (
      <div className="screen-content coordinator-screen" data-testid="coordinator-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Admin</span>
          <h1>Weekly coverage</h1>
        </header>
        <div className="empty-state">
          <p>No upcoming week has been created yet.</p>
          {createWeekError ? <div className="auth-error" role="alert">{createWeekError}</div> : null}
          {isCoordinator ? (
            <button className="primary-button" data-testid="create-week-coord" disabled={creatingWeek} onClick={onCreateWeek}>
              {creatingWeek ? "Creating…" : "Create next week"}
            </button>
          ) : (
            <p className="helper-copy">Waiting for an admin to create the week.</p>
          )}
        </div>
      </div>
    );
  }

  if (week.trips.length === 0) {
    return (
      <div className="screen-content coordinator-screen" data-testid="coordinator-screen">
        <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
        <header className="page-title">
          <span className="eyebrow">Admin</span>
          <h1>Weekly coverage</h1>
          <p>{weekLabel(week.week.starts_on)}</p>
        </header>
        <div className="empty-state" data-testid="admin-no-trips">
          <p><strong>No carpool trips this week</strong></p>
          <p className="helper-copy">No household check-ins or schedule generation are needed.</p>
        </div>
      </div>
    );
  }

  const submittedCount = overview?.households.filter((h) => h.status === "submitted").length ?? 0;
  const draftCount = overview?.households.filter((h) => h.status === "draft").length ?? 0;
  const notStartedCount = overview?.households.filter((h) => h.status === "not_started").length ?? 0;
  const notStartedHouseholds = overview?.households.filter((h) => h.status === "not_started") ?? [];
  const uncoveredTripEntries = Array.from(uncoveredRidersByTrip.entries()).filter(([, children]) => children.length > 0);

  const hasAttentionItems = uncoveredTripEntries.length > 0 || adminDeclinedAlerts.length > 0 || notStartedHouseholds.length > 0;

  const scheduleVersionId = adminAssignTarget?.versionId ?? "";
  const scheduleTrips = week?.trips ?? [];
  const assignTrip = adminAssignTarget ? scheduleTrips.find((t) => t.id === adminAssignTarget.tripId) : null;
  const eligibleDrivers = adminRoster ? adminRoster.memberships
    .filter((m) => m.status === "active")
    .map((m) => {
      const profile = adminRoster.profiles.find((p) => p.id === m.profile_id);
      const vehicle = resolveDriverVehicle(
        adminRoster.vehicles.filter((v) => v.household_id === m.household_id),
        m.profile_id,
      );
      return { membership: m, profile, vehicle };
    })
    .filter((d) => d.profile && d.vehicle) : [];

  return (
    <div className="screen-content coordinator-screen" data-testid="coordinator-screen">
      <AppHeader avatarUrl={avatarUrl} onAccount={onAccount} />
      <header className="page-title">
        <span className="eyebrow">Admin</span>
        <h1>Weekly coverage</h1>
        <p>{weekLabel(week.week.starts_on)}</p>
      </header>

      {createWeekError ? <div className="auth-error" role="alert">{createWeekError}</div> : null}

      {scheduleStatus ? (
        <div className="admin-status-line">
          {scheduleStatus === "published" && schedulePublishedAt
            ? <><ClockIcon width="14" height="14" /> Published {new Date(schedulePublishedAt).toLocaleDateString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" })}</>
            : scheduleGeneratedAt
              ? <><ClockIcon width="14" height="14" /> Last generated {new Date(scheduleGeneratedAt).toLocaleDateString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" })} · Auto-publishes {week?.week.confirmation_deadline ? new Date(week.week.confirmation_deadline).toLocaleDateString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" }) : "Sun 8 PM"}</>
              : null}
        </div>
      ) : null}

      {hasAttentionItems ? (
        <section className="admin-triage">
          <div className="section-heading-row"><h2>Needs your attention</h2></div>

          {uncoveredTripEntries.length > 0 ? (
            <div className="decline-alert decline-alert--admin" data-testid="uncovered-alert-admin">
              <div className="decline-alert-header">
                <ExclamationTriangleIcon width="20" height="20" />
                <h2>{uncoveredTripEntries.length} trip{uncoveredTripEntries.length !== 1 ? "s" : ""} with uncovered children</h2>
              </div>
              <p className="decline-alert-body">
                Some children don't have a driver assigned. Assign a driver or wait for families to volunteer.
              </p>
              <div className="triage-list">
                {uncoveredTripEntries.map(([tripId, children]) => {
                  const trip = scheduleTrips.find((t) => t.id === tripId);
                  if (!trip) return null;
                  const tripDate = formatTripDate(trip.service_date);
                  const direction = trip.direction === "morning" ? "AM" : formatMeetingTime(trip.meeting_time);
                  return (
                    <div className="triage-item triage-item--uncovered" key={tripId}>
                      <div className="triage-item-info">
                        <strong>{tripDate.weekday} · {direction}</strong>
                        <span>Needs ride: {children.map((c) => c.first_name).join(", ")}</span>
                      </div>
                      {scheduleVersionId ? (
                        <button className="secondary-button triage-action" onClick={() => onAssignDriver(tripId, scheduleVersionId)}>
                          Assign driver
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {adminDeclinedAlerts.length > 0 ? (
            <div className="decline-alert decline-alert--admin" data-testid="decline-alert-admin">
              <div className="decline-alert-header">
                <ExclamationTriangleIcon width="20" height="20" />
                <h2>{adminDeclinedAlerts.length} drive{adminDeclinedAlerts.length !== 1 ? "s" : ""} declined, no volunteer yet</h2>
              </div>
              <p className="decline-alert-body">
                Affected parents can volunteer from their home screen, or you can assign a driver directly.
              </p>
              <div className="triage-list">
                {adminDeclinedAlerts.map((alert) => {
                  const tripDate = formatTripDate(alert.trip.service_date);
                  const direction = alert.trip.direction === "morning" ? "AM" : formatMeetingTime(alert.trip.meeting_time);
                  const driverName = alert.driverProfile?.full_name ?? "Unknown";
                  return (
                    <div className="triage-item triage-item--declined" key={alert.assignment.id}>
                      <div className="triage-item-info">
                        <strong>{tripDate.weekday} · {direction}</strong>
                        <span>{driverName} declined · {alert.children.map((c) => c.first_name).join(", ")}</span>
                      </div>
                      {scheduleVersionId ? (
                        <button className="secondary-button triage-action" onClick={() => onAssignDriver(alert.trip.id, scheduleVersionId)}>
                          Assign driver
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {notStartedHouseholds.length > 0 ? (
            <div className="decline-alert decline-alert--admin">
              <div className="decline-alert-header">
                <ExclamationTriangleIcon width="20" height="20" />
                <h2>{notStartedHouseholds.length} household{notStartedHouseholds.length !== 1 ? "s" : ""} haven't checked in</h2>
              </div>
              <p className="decline-alert-body">
                Their children aren't in the schedule. Contact them to find out their ride needs.
              </p>
              <div className="triage-list">
                {notStartedHouseholds.map((h) => (
                  <div className="triage-item triage-item--not-started" key={h.household.id}>
                    <div className="triage-item-info">
                      <strong>{h.household.name}</strong>
                      <span>Not checked in</span>
                    </div>
                    <button className="secondary-button triage-action" onClick={onContactHousehold}>
                      Contact
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </section>
      ) : scheduleStatus === "published" ? (
        <div className="on-track-notice">
          <CheckCircledIcon width="20" height="20" />
          <span>Schedule published — nothing needs your attention.</span>
        </div>
      ) : (
        <div className="on-track-notice">
          <CheckCircledIcon width="20" height="20" />
          <span>On track — nothing needs your attention.</span>
        </div>
      )}

      {generateWarning ? (
        <div className="auth-error" role="alert" data-testid="generate-warning">
          {generateWarning}
        </div>
      ) : null}

      {schedule && week?.trips?.length ? (
        <section className="coordinator-section" data-testid="week-status-section">
          <div className="section-heading-row">
            <h2>Week status</h2>
            <span className="week-status-strip" data-testid="week-status-strip">
              <span><CheckCircledIcon width="14" height="14" /> {declinedCount + uncoveredCount > 0 ? tentativeCount + (schedule ? Array.from(schedule.rostersByTrip.values()).flat().filter(r => r.driverAssignment.status === "confirmed").length : 0) : 0} drives</span>
            </span>
          </div>
          <div className="week-status-detail">
            {(() => {
              const sortedTrips = week.trips.slice().sort((a, b) =>
                a.service_date.localeCompare(b.service_date) || tripSlotSort(a, b),
              );
              let lastDate = "";
              return sortedTrips.flatMap((trip) => {
                const dateInfo = formatTripDate(trip.service_date);
                const rosters = schedule.rostersByTrip.get(trip.id) ?? [];
                const uncovered = uncoveredRidersByTrip.get(trip.id) ?? [];
                const activeRosters = rosters.filter(r =>
                  r.driverAssignment.status !== "declined" &&
                  r.driverAssignment.status !== "released" &&
                  r.driverAssignment.status !== "expired",
                );
                const elements: React.ReactNode[] = [];
                if (trip.service_date !== lastDate) {
                  lastDate = trip.service_date;
                  elements.push(
                    <div key={`date-${trip.id}`} className="week-status-date">
                      {dateInfo.weekdayFull}, {dateInfo.short}
                    </div>,
                  );
                }
                const dirLabel = trip.direction === "morning" ? "Morning" : "Afternoon";
                const time = formatMeetingTime(trip.meeting_time);
                elements.push(
                  <div key={trip.id} className="week-status-trip">
                    <div className="week-status-trip-label">{dirLabel} ({time})</div>
                    {activeRosters.length === 0 ? (
                      <div className="week-status-uncovered">
                        ⚠️ No driver{uncovered.length > 0 ? ` — ${uncovered.length} rider${uncovered.length !== 1 ? "s" : ""} uncovered: ${uncovered.map(c => c.first_name).join(", ")}` : ""}
                      </div>
                    ) : (
                      activeRosters.map((entry) => (
                        <div key={entry.driverAssignment.id} className="week-status-driver">
                          <span className={`roster-status roster-status--${entry.driverAssignment.status === "confirmed" ? "confirmed" : "tentative"}`}>
                            {entry.driverAssignment.status === "confirmed" ? "✅" : "⏳"}
                          </span>
                          <strong>{entry.driverProfile.full_name}</strong>
                          {entry.vehicle?.label ? <span className="week-status-vehicle"> ({entry.vehicle.label})</span> : null}
                          <span className="week-status-kids">
                            {entry.children.length > 0 ? entry.children.map(c => c.first_name).join(", ") : "No kids"}
                          </span>
                        </div>
                      ))
                    )}
                    {uncovered.length > 0 && activeRosters.length > 0 ? (
                      <div className="week-status-uncovered">
                        ⚠️ Uncovered: {uncovered.map(c => c.first_name).join(", ")}
                      </div>
                    ) : null}
                  </div>,
                );
                return elements;
              });
            })()}
          </div>
          {overview?.households ? (
            <div className="week-status-checkins">
              <strong>Check-ins:</strong>{" "}
              {overview.households.filter(h => h.status === "submitted").length} submitted{" · "}
              {overview.households.filter(h => h.status !== "submitted").length} not submitted
              {(() => {
                const pending = overview.households.filter(h => h.status !== "submitted");
                return pending.length > 0
                  ? ` (${pending.map(h => h.household.name).join(", ")})`
                  : "";
              })()}
            </div>
          ) : null}
        </section>
      ) : null}

      {overviewError ? (
        <section className="coverage-summary coverage-summary--error">
          <div className="auth-error" role="alert">{overviewError}</div>
          <button className="secondary-button" data-testid="retry-load-overview" onClick={onReloadOverview}>Retry overview</button>
        </section>
      ) : (
        <section className="coverage-summary">
          <div><strong>{submittedCount}</strong><span>Submitted</span></div>
          <div><strong>{draftCount}</strong><span>In progress</span></div>
          <div className="coverage-summary--alert"><strong>{notStartedCount}</strong><span>Not started</span></div>
        </section>
      )}

      <section className="coordinator-section">
        <div className="section-heading-row"><h2>Household responses</h2></div>
        <div className="household-status-list">
          {overview?.households.length ? overview.households.map((h) => (
            <div className="household-status-row" key={h.household.id}>
              <strong>{h.household.name}</strong>
              <span className={`status-chip status-chip--${h.status}`}>
                {h.status === "submitted" ? "Submitted" : h.status === "draft" ? "In progress" : "Not started"}
              </span>
            </div>
          )) : (
            <p className="helper-copy">No households yet.</p>
          )}
        </div>
      </section>

      <section className="coordinator-section">
        <div className="section-heading-row"><h2>Trip demand</h2><span>Riders · seats</span></div>
        <div className="coverage-table">
          {overview?.trips.length ? overview.trips.map((tripOverview) => {
            const tripDate = formatTripDate(tripOverview.trip.service_date);
            const direction = tripOverview.trip.direction === "morning" ? "AM" : formatMeetingTime(tripOverview.trip.meeting_time);
            const covered = tripOverview.seatCount >= tripOverview.riderCount && tripOverview.riderCount > 0;
            const noRiders = tripOverview.riderCount === 0;
            return (
              <div className="coverage-row" key={tripOverview.trip.id}>
                <strong>{tripDate.weekday} · {direction}</strong>
                <span>{tripOverview.riderCount} riders</span>
                <span>{tripOverview.seatCount} seats</span>
                <span className={noRiders ? "neutral" : covered ? "positive" : "negative"}>
                  {noRiders ? "No riders" : covered ? "Covered" : "Short"}
                </span>
                {!covered && !noRiders ? (
                  <div className="coverage-uncovered">
                    {(() => {
                      const uncovered = uncoveredRidersByTrip.get(tripOverview.trip.id) ?? [];
                      return uncovered.length > 0
                        ? `Needs ride: ${uncovered.map((c) => c.first_name).join(", ")}`
                        : null;
                    })()}
                  </div>
                ) : null}
              </div>
            );
          }) : (
            <p className="helper-copy">No trips yet.</p>
          )}
        </div>
      </section>

      {isCoordinator && week ? (
        <section className="coordinator-section admin-override">
          <div className="section-heading-row"><h2>Overrides</h2><span className="helper-copy">Automated Sun 7 AM &amp; 8 PM</span></div>
          <div className="coordinator-generate">
            {generateError ? <div className="auth-error" role="alert">{generateError}</div> : null}
            {scheduleStatus === "draft" ? (
              <>
                <button className="secondary-button" data-testid="generate-schedule-coord" disabled={generating} onClick={onGenerate}>
                  {generating ? "Generating…" : "Regenerate draft"}
                </button>
                {(() => {
                  const deadlinePassed = week?.week.confirmation_deadline
                    ? new Date() > new Date(week.week.confirmation_deadline)
                    : true;
                  const canPublish = tentativeCount === 0 || deadlinePassed;
                  return (
                    <button
                      className="primary-button"
                      data-testid="publish-schedule"
                      disabled={publishing || !canPublish}
                      onClick={onPublish}
                    >
                      {publishing
                        ? "Publishing…"
                        : tentativeCount > 0 && !deadlinePassed
                          ? `${tentativeCount} awaiting confirmation`
                          : tentativeCount > 0 && deadlinePassed
                            ? `Publish (${tentativeCount} unconfirmed will expire)`
                            : "Publish schedule"}
                    </button>
                  );
                })()}
                <small className="helper-copy">
                  {tentativeCount > 0
                    ? new Date() > new Date(week?.week.confirmation_deadline ?? 0)
                      ? `${tentativeCount} driver${tentativeCount !== 1 ? "s" : ""} haven't confirmed. Publishing will expire their assignments and flag those trips as uncovered.`
                      : `${tentativeCount} driver${tentativeCount !== 1 ? "s" : ""} haven't confirmed yet. Wait for confirmations or the confirmation deadline.`
                    : uncoveredCount > 0
                      ? "Publishing will lock this schedule. Uncovered trips will be flagged for families."
                      : "Publishing locks this schedule for all families."}
                </small>
              </>
            ) : scheduleStatus === "published" ? (
                <>
                  <div className="publish-notice">
                    <CheckCircledIcon width="18" height="18" />
                    <span><strong>Schedule published</strong><small>Families can see the final roster.</small></span>
                  </div>
                  {confirmRegenerate ? (
                    <div className="confirm-code-block" data-testid="confirm-regenerate">
                      <p className="confirm-code-warning">This will replace the published schedule. The new schedule goes live immediately. Continue?</p>
                      <div className="confirm-code-actions">
                        <button className="primary-button" data-testid="regenerate-schedule-coord" disabled={generating} onClick={() => { onGenerate(); setConfirmRegenerate(false); }}>
                          {generating ? "Generating…" : "Yes, replace schedule"}
                        </button>
                        <button className="text-button" disabled={generating} onClick={() => setConfirmRegenerate(false)}>Cancel</button>
                      </div>
                    </div>
                  ) : (
                    <button className="secondary-button" disabled={generating} onClick={() => setConfirmRegenerate(true)}>
                      {generating ? "Generating…" : "Replace published schedule"}
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button className="primary-button" data-testid="generate-schedule-coord" disabled={generating} onClick={onGenerate}>
                    {generating ? "Generating…" : "Generate draft schedule"}
                  </button>
                  <small className="helper-copy">Creates a new draft version using {`greedy-v1`}. A draft is generated automatically after the check-in deadline.</small>
                </>
              )}
          </div>
        </section>
      ) : null}

      <BottomSheet
        open={adminAssignTarget !== null}
        onOpenChange={(open) => { if (!open) onCloseAssignSheet(); }}
        title="Assign a driver"
        description={assignTrip ? `${formatTripDate(assignTrip.service_date).weekday} · ${assignTrip.direction === "morning" ? "AM" : formatMeetingTime(assignTrip.meeting_time)}` : undefined}
      >
        {manualAssignError ? <div className="auth-error" role="alert" style={{ marginBottom: 12 }}>{manualAssignError}</div> : null}
        <div className="assign-driver-list">
          {eligibleDrivers.length === 0 ? (
            <p className="helper-copy">No active members with vehicles found.</p>
          ) : (
            eligibleDrivers.map(({ membership, profile, vehicle }) => (
              <button
                key={`${profile!.id}-${vehicle!.id}`}
                className="assign-driver-row"
                disabled={manualAssignWorking}
                onClick={() => {
                  if (adminAssignTarget) {
                    onManuallyAssign(adminAssignTarget.tripId, adminAssignTarget.versionId, profile!.id, vehicle!.id);
                  }
                }}
              >
                <span className="assign-driver-name">{profile!.full_name}</span>
                <span className="assign-driver-vehicle">{vehicle!.label} · {vehicle!.child_passenger_capacity} seats</span>
              </button>
            ))
          )}
        </div>
        {manualAssignWorking ? <p className="helper-copy" style={{ marginTop: 12 }}>Assigning…</p> : null}
      </BottomSheet>
    </div>
  );
}

function AccountScreen({
  profile,
  setup,
  setupLoading,
  setupError,
  groupChildren,
  repository,
  householdId,
  groupId,
  onReloadHousehold,
  onBack,
  onSignOut,
  working,
}: {
  profile: Tables<"profiles">;
  setup: HouseholdSetup | null;
  setupLoading: boolean;
  setupError: string | null;
  groupChildren: Tables<"children">[];
  repository: CarpoolRepository;
  householdId: string;
  groupId: string;
  onReloadHousehold: () => void;
  onBack: () => void;
  onSignOut: () => void;
  working: boolean;
}) {
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(profile.full_name);
  const [nameWorking, setNameWorking] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);

  const [editingPhone, setEditingPhone] = useState(false);
  const [phoneDraft, setPhoneDraft] = useState(profile.phone ?? "");
  const [phoneWorking, setPhoneWorking] = useState(false);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [shareWorking, setShareWorking] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);

  const [newChildFirst, setNewChildFirst] = useState("");
  const [newChildLast, setNewChildLast] = useState("");
  const [childWorking, setChildWorking] = useState(false);
  const [childError, setChildError] = useState<string | null>(null);
  const [editingChildId, setEditingChildId] = useState<string | null>(null);
  const [editChildFirst, setEditChildFirst] = useState("");
  const [editChildLast, setEditChildLast] = useState("");
  const [editChildWorking, setEditChildWorking] = useState(false);
  const [buddyWorkingId, setBuddyWorkingId] = useState<string | null>(null);
  const [buddyError, setBuddyError] = useState<string | null>(null);
  const [photoWorkingId, setPhotoWorkingId] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [childPhoneDraft, setChildPhoneDraft] = useState<Record<string, string>>({});
  const [childPhoneWorkingId, setChildPhoneWorkingId] = useState<string | null>(null);
  const [childPhoneError, setChildPhoneError] = useState<string | null>(null);
  const [avatarWorking, setAvatarWorking] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);

  const [vehicleLabel, setVehicleLabel] = useState("");
  const [vehicleCapacity, setVehicleCapacity] = useState("4");
  const [vehicleNotes, setVehicleNotes] = useState("");
  const [vehicleWorking, setVehicleWorking] = useState(false);
  const [vehicleError, setVehicleError] = useState<string | null>(null);
  const [vehicleFormOpen, setVehicleFormOpen] = useState(false);
  const [editingVehicleId, setEditingVehicleId] = useState<string | null>(null);
  const [vehicleDriverTag, setVehicleDriverTag] = useState<string>("");

  const [joinCode, setJoinCode] = useState<string | null>(null);
  const [codeWorking, setCodeWorking] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [confirmNewCode, setConfirmNewCode] = useState(false);

  const [driveDefaults, setDriveDefaults] = useState<DefaultDrivePref[]>(emptyDriveDefaults());
  const [driveDefaultsLoading, setDriveDefaultsLoading] = useState(true);
  const [driveDefaultsSaving, setDriveDefaultsSaving] = useState(false);
  const [driveDefaultsError, setDriveDefaultsError] = useState<string | null>(null);

  const [rideNeeds, setRideNeeds] = useState<DefaultRideNeed[]>([]);
  const [rideNeedsLoading, setRideNeedsLoading] = useState(true);
  const [standardWeekSaving, setStandardWeekSaving] = useState(false);
  const [standardWeekError, setStandardWeekError] = useState<string | null>(null);

  const householdVehicles = (setup?.vehicles ?? []).filter((v) => v.active);
  const driverNameById = new Map(
    (setup?.adults ?? []).map(({ profile: adult }) => [adult.id, adult.full_name]),
  );

  const openAddVehicleForm = () => {
    setEditingVehicleId(null);
    setVehicleLabel("");
    setVehicleCapacity("4");
    setVehicleNotes("");
    setVehicleDriverTag(profile.id);
    setVehicleError(null);
    setVehicleFormOpen(true);
  };

  const openEditVehicleForm = (vehicle: Tables<"vehicles">) => {
    setEditingVehicleId(vehicle.id);
    setVehicleLabel(vehicle.label);
    setVehicleCapacity(String(vehicle.child_passenger_capacity));
    setVehicleNotes(vehicle.notes ?? "");
    setVehicleDriverTag(vehicle.default_driver_id ?? "");
    setVehicleError(null);
    setVehicleFormOpen(true);
  };

  const closeVehicleForm = () => {
    setVehicleFormOpen(false);
    setEditingVehicleId(null);
    setVehicleError(null);
  };

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const [defaults, needs] = await Promise.all([
          repository.getDefaultDrivePreferences(profile.id),
          repository.getDefaultRideNeeds(householdId),
        ]);
        if (mounted) {
          if (defaults.length > 0) setDriveDefaults(defaults);
          const childIds = new Set((setup?.children ?? []).map((c) => c.id));
          setRideNeeds(needs.filter((n) => childIds.has(n.child_id)));
        }
      } catch {
        /* silent — defaults stay empty */
      } finally {
        if (mounted) {
          setDriveDefaultsLoading(false);
          setRideNeedsLoading(false);
        }
      }
    })();
    return () => { mounted = false; };
  }, [repository, profile.id, householdId]);

  const saveStandardWeek = async () => {
    setStandardWeekSaving(true);
    setStandardWeekError(null);
    try {
      await repository.saveDefaultRideNeeds(householdId, rideNeeds);
      await repository.saveDefaultDrivePreferences(driveDefaults);
    } catch (nextError) {
      setStandardWeekError(readableError(nextError));
    } finally {
      setStandardWeekSaving(false);
    }
  };

  const saveName = async () => {
    const normalized = nameDraft.trim().replace(/\s+/g, " ");
    if (normalized.split(" ").filter(Boolean).length < 2) {
      setNameError("Please enter the full name other parents should see.");
      return;
    }
    setNameWorking(true);
    setNameError(null);
    try {
      await repository.updateCurrentProfile(normalized);
      setEditingName(false);
      await onReloadHousehold();
    } catch (nextError) {
      setNameError(readableError(nextError));
    } finally {
      setNameWorking(false);
    }
  };

  const savePhone = async () => {
    const digits = phoneDraft.replace(/\D/g, "");
    if (digits.length < 7) {
      setPhoneError("Enter a phone number so other parents can reach you.");
      return;
    }
    setPhoneWorking(true);
    setPhoneError(null);
    try {
      await repository.updateCurrentProfile({ phone: phoneDraft });
      setEditingPhone(false);
      await onReloadHousehold();
    } catch (nextError) {
      setPhoneError(readableError(nextError));
    } finally {
      setPhoneWorking(false);
    }
  };

  const toggleSharePhone = async () => {
    setShareWorking(true);
    setShareError(null);
    try {
      await repository.updateCurrentProfile({ sharePhone: !profile.share_phone });
      await onReloadHousehold();
    } catch (nextError) {
      setShareError(readableError(nextError));
    } finally {
      setShareWorking(false);
    }
  };

  const toggleShareEmail = async () => {
    setShareWorking(true);
    setShareError(null);
    try {
      await repository.updateCurrentProfile({ shareEmail: !profile.share_email });
      await onReloadHousehold();
    } catch (nextError) {
      setShareError(readableError(nextError));
    } finally {
      setShareWorking(false);
    }
  };

  const addChild = async () => {
    setChildWorking(true);
    setChildError(null);
    try {
      await repository.addChild(householdId, groupId, newChildFirst, newChildLast);
      setNewChildFirst("");
      setNewChildLast("");
      await onReloadHousehold();
    } catch (nextError) {
      setChildError(readableError(nextError));
    } finally {
      setChildWorking(false);
    }
  };

  const removeChild = async (childId: string) => {
    setChildWorking(true);
    setChildError(null);
    try {
      await repository.deactivateChild(childId);
      await onReloadHousehold();
    } catch (nextError) {
      setChildError(readableError(nextError));
    } finally {
      setChildWorking(false);
    }
  };

  const saveEditChild = async (childId: string) => {
    setEditChildWorking(true);
    setChildError(null);
    try {
      await repository.updateChild(childId, {
        firstName: editChildFirst,
        lastName: editChildLast,
      });
      setEditingChildId(null);
      await onReloadHousehold();
    } catch (nextError) {
      setChildError(readableError(nextError));
    } finally {
      setEditChildWorking(false);
    }
  };

  const setBuddy = async (childId: string, buddyChildId: string | null) => {
    setBuddyWorkingId(childId);
    setBuddyError(null);
    try {
      await repository.updateChild(childId, { preferredBuddyChildId: buddyChildId });
      await onReloadHousehold();
    } catch (nextError) {
      setBuddyError(readableError(nextError));
    } finally {
      setBuddyWorkingId(null);
    }
  };

  const uploadChildPhoto = async (childId: string, file: File | null) => {
    if (!file) return;
    setPhotoWorkingId(childId);
    setPhotoError(null);
    try {
      const publicUrl = await repository.uploadChildPhoto(householdId, childId, file);
      await repository.updateChild(childId, { photoUrl: publicUrl });
      await onReloadHousehold();
    } catch (nextError) {
      setPhotoError(readableError(nextError));
    } finally {
      setPhotoWorkingId(null);
    }
  };

  const saveChildPhone = async (childId: string) => {
    const draft = (childPhoneDraft[childId] ?? "").trim();
    const digits = draft.replace(/\D/g, "");
    if (draft && digits.length < 7) {
      setChildPhoneError("Enter a valid phone number, or clear it to remove.");
      return;
    }
    setChildPhoneWorkingId(childId);
    setChildPhoneError(null);
    try {
      await repository.updateChild(childId, { phone: draft || null });
      setChildPhoneDraft((prev) => { const next = { ...prev }; delete next[childId]; return next; });
      await onReloadHousehold();
    } catch (nextError) {
      setChildPhoneError(readableError(nextError));
    } finally {
      setChildPhoneWorkingId(null);
    }
  };

  const uploadParentAvatar = async (file: File | null) => {
    if (!file) return;
    setAvatarWorking(true);
    setAvatarError(null);
    try {
      const publicUrl = await repository.uploadParentAvatar(profile.id, file);
      await repository.updateCurrentProfile({ avatarUrl: publicUrl });
      await onReloadHousehold();
    } catch (nextError) {
      setAvatarError(readableError(nextError));
    } finally {
      setAvatarWorking(false);
    }
  };

  const removeVehicle = async (vehicleId: string) => {
    setVehicleWorking(true);
    setVehicleError(null);
    try {
      await repository.deactivateVehicle(vehicleId, groupId);
      await onReloadHousehold();
    } catch (nextError) {
      setVehicleError(readableError(nextError));
    } finally {
      setVehicleWorking(false);
    }
  };

  const saveVehicle = async () => {
    const capacity = Number(vehicleCapacity);
    if (!Number.isFinite(capacity)) {
      setVehicleError("Enter a number of passenger seats.");
      return;
    }
    setVehicleWorking(true);
    setVehicleError(null);
    try {
      const fields = {
        label: vehicleLabel,
        childPassengerCapacity: capacity,
        notes: vehicleNotes || undefined,
      };
      const driverTag = vehicleDriverTag || null;
      if (editingVehicleId) {
        await repository.updateVehicle(editingVehicleId, householdId, groupId, fields, driverTag);
      } else {
        await repository.addVehicle(householdId, groupId, fields, driverTag ?? profile.id);
      }
      setVehicleFormOpen(false);
      setEditingVehicleId(null);
      await onReloadHousehold();
    } catch (nextError) {
      setVehicleError(readableError(nextError));
    } finally {
      setVehicleWorking(false);
    }
  };

  const showDriverPicker = householdVehicles.length >= 2 || (!editingVehicleId && householdVehicles.length >= 1);
  const vehicleForm = (
    <div className="household-form" data-testid="vehicle-form" style={{ flex: 1 }}>
      <label className="auth-field">
        <span>Vehicle label</span>
        <KeyboardInput
          value={vehicleLabel}
          onChange={(event) => setVehicleLabel(event.target.value)}
          placeholder="For example, Blue Subaru"
          autoComplete="off"
        />
      </label>
      <label className="auth-field">
        <span>Passenger seats</span>
        <KeyboardInput
          value={vehicleCapacity}
          onChange={(event) => setVehicleCapacity(event.target.value.replace(/[^0-9]/g, ""))}
          inputMode="numeric"
          placeholder="1 to 12"
          autoComplete="off"
        />
        <small>Total child-passenger capacity. Includes your own children when riding.</small>
      </label>
      <label className="auth-field">
        <span>Notes (optional)</span>
        <KeyboardInput
          value={vehicleNotes}
          onChange={(event) => setVehicleNotes(event.target.value)}
          placeholder="Anything drivers need to know"
          autoComplete="off"
        />
      </label>
      {showDriverPicker ? (
        <label className="buddy-picker">
          <span>Who drives this car?</span>
          <select
            value={vehicleDriverTag}
            onChange={(event) => setVehicleDriverTag(event.target.value)}
            aria-label="Who drives this car"
          >
            {(setup?.adults ?? []).map(({ profile: adult }) => (
              <option key={adult.id} value={adult.id}>{adult.full_name}</option>
            ))}
          </select>
          <small>Used automatically when this parent offers to drive.</small>
        </label>
      ) : null}
      {vehicleError ? <div className="auth-error" role="alert">{vehicleError}</div> : null}
      <div className="household-row-actions">
        <button className="primary-button" disabled={vehicleWorking} onClick={() => void saveVehicle()}>
          {vehicleWorking ? "Saving…" : editingVehicleId ? "Save vehicle" : "Add vehicle"}
        </button>
        <button className="text-button" disabled={vehicleWorking} onClick={closeVehicleForm}>Cancel</button>
      </div>
    </div>
  );

  const regenerateCode = async () => {
    setCodeWorking(true);
    setCodeError(null);
    try {
      const code = await repository.regenerateJoinCode(householdId);
      setJoinCode(code);
    } catch (nextError) {
      setCodeError(readableError(nextError));
    } finally {
      setCodeWorking(false);
    }
  };

  return (
    <div className="screen-content detail-screen account-screen" data-testid="account-screen">
      <header className="subpage-header">
        <button onClick={onBack} aria-label="Back to home"><Cross2Icon /></button>
        <div><span className="eyebrow">Your account</span><h1>Household profile</h1></div>
      </header>
      <section className="account-card">
        <PhotoButton url={profile.avatar_url} name={profile.full_name} className="account-avatar" />
        <div>
          <strong>{profile.full_name}</strong>
          <small>{profile.email}</small>
          <div className="account-avatar-upload">
            <label className="inline-action child-photo-upload">
              <span>{avatarWorking ? "Uploading…" : profile.avatar_url ? "Change photo" : "Add your photo"}</span>
              <input
                type="file"
                accept="image/*"
                disabled={avatarWorking}
                onChange={(event) => void uploadParentAvatar(event.target.files?.[0] ?? null)}
                style={{ display: "none" }}
              />
            </label>
            {!profile.avatar_url ? (
              <small className="account-avatar-nudge">So other parents recognize you in the directory and drive rosters.</small>
            ) : null}
            {avatarError ? <div className="auth-error" role="alert">{avatarError}</div> : null}
          </div>
        </div>
      </section>

      <section className="household-section" aria-labelledby="name-section-heading">
        <div className="section-heading-row">
          <h2 id="name-section-heading">Your name</h2>
          {!editingName ? <button className="inline-action" onClick={() => { setNameDraft(profile.full_name); setEditingName(true); }}>Edit</button> : null}
        </div>
        {editingName ? (
          <div className="household-form">
            <label className="auth-field">
              <span>Full name</span>
              <KeyboardInput
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                autoComplete="name"
                placeholder="First and last name"
              />
            </label>
            {nameError ? <div className="auth-error" role="alert">{nameError}</div> : null}
            <button className="primary-button" disabled={nameWorking} onClick={() => void saveName()}>
              {nameWorking ? "Saving…" : "Save name"}
            </button>
            <button className="text-button" disabled={nameWorking} onClick={() => { setEditingName(false); setNameError(null); }}>Cancel</button>
          </div>
        ) : (
          <p className="household-static">{profile.full_name}</p>
        )}
      </section>

      <section className="household-section" aria-labelledby="phone-section-heading">
        <div className="section-heading-row">
          <h2 id="phone-section-heading">Your phone</h2>
          {!editingPhone ? <button className="inline-action" onClick={() => { setPhoneDraft(profile.phone ?? ""); setEditingPhone(true); }}>Edit</button> : null}
        </div>
        {editingPhone ? (
          <div className="household-form">
            <label className="auth-field">
              <span>Phone number</span>
              <KeyboardInput
                value={phoneDraft}
                onChange={(event) => setPhoneDraft(event.target.value)}
                autoComplete="tel"
                inputMode="tel"
                placeholder="(415) 555-0100"
              />
            </label>
            {phoneError ? <div className="auth-error" role="alert">{phoneError}</div> : null}
            <button className="primary-button" disabled={phoneWorking} onClick={() => void savePhone()}>
              {phoneWorking ? "Saving…" : "Save phone"}
            </button>
            <button className="text-button" disabled={phoneWorking} onClick={() => { setEditingPhone(false); setPhoneError(null); }}>Cancel</button>
          </div>
        ) : (
          <p className="household-static">{profile.phone ?? "Not set"}</p>
        )}
      </section>

      <section className="household-section" aria-labelledby="sharing-section-heading">
        <h2 id="sharing-section-heading">Parent directory</h2>
        <p className="helper-copy">Control what other parents in your carpool can see.</p>
        <label className="share-toggle-row">
          <span>
            <strong>Show my phone in directory</strong>
            <small>Other parents can see your phone number.</small>
          </span>
          <input
            type="checkbox"
            checked={profile.share_phone}
            disabled={shareWorking}
            onChange={() => void toggleSharePhone()}
          />
        </label>
        <label className="share-toggle-row">
          <span>
            <strong>Show my email in directory</strong>
            <small>Other parents can see your email address.</small>
          </span>
          <input
            type="checkbox"
            checked={profile.share_email}
            disabled={shareWorking}
            onChange={() => void toggleShareEmail()}
          />
        </label>
        {shareError ? <div className="auth-error" role="alert">{shareError}</div> : null}
      </section>

      <section className="household-section" aria-labelledby="children-section-heading">
        <div className="section-heading-row">
          <h2 id="children-section-heading">Children</h2>
        </div>
        {setupLoading && !setup ? <p className="household-static">Loading…</p> : null}
        {setupError ? <div className="auth-error" role="alert">{setupError}</div> : null}
        {buddyError ? <div className="auth-error" role="alert">{buddyError}</div> : null}
        <ul className="household-list" data-testid="child-list">
          {setup?.children.length ? setup.children.map((child) => (
            <li key={child.id} className="household-list-row">
              {editingChildId === child.id ? (
                <div className="household-form" style={{ flex: 1 }}>
                  <div className="household-name-row">
                    <label className="auth-field">
                      <span>First name</span>
                      <KeyboardInput
                        value={editChildFirst}
                        onChange={(event) => setEditChildFirst(event.target.value)}
                        placeholder="First name"
                        autoComplete="off"
                      />
                    </label>
                    <label className="auth-field">
                      <span>Last name</span>
                      <KeyboardInput
                        value={editChildLast}
                        onChange={(event) => setEditChildLast(event.target.value)}
                        placeholder="Last name"
                        autoComplete="off"
                      />
                    </label>
                  </div>
                  <div className="household-row-actions">
                    <button className="primary-button" disabled={editChildWorking} onClick={() => void saveEditChild(child.id)}>
                      {editChildWorking ? "Saving…" : "Save"}
                    </button>
                    <button className="text-button" onClick={() => setEditingChildId(null)}>Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="child-row-content">
                  <div className="child-row-header">
                    <PhotoButton url={child.photo_url} name={`${child.first_name} ${child.last_name}`} className="child-photo-thumb child-photo-thumb--small" />
                    <span><strong>{child.first_name} {child.last_name}</strong></span>
                    <div className="household-row-actions">
                      <button
                        className="inline-action"
                        disabled={childWorking || buddyWorkingId === child.id || photoWorkingId === child.id}
                        onClick={() => { setEditingChildId(child.id); setEditChildFirst(child.first_name); setEditChildLast(child.last_name); }}
                      >
                        Edit
                      </button>
                      <button
                        className="text-button household-remove"
                        disabled={childWorking || buddyWorkingId === child.id || photoWorkingId === child.id}
                        onClick={() => void removeChild(child.id)}
                        aria-label={`Remove ${child.first_name} ${child.last_name}`}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  <div className="child-photo-row">
                    <label className="inline-action child-photo-upload">
                      <span>{photoWorkingId === child.id ? "Uploading…" : "Upload photo"}</span>
                      <input
                        type="file"
                        accept="image/*"
                        disabled={photoWorkingId === child.id}
                        onChange={(event) => void uploadChildPhoto(child.id, event.target.files?.[0] ?? null)}
                        style={{ display: "none" }}
                      />
                    </label>
                  </div>
                  <div className="child-phone-row">
                    <label className="auth-field child-phone-field">
                      <span>{child.first_name}'s phone {child.phone ? <em>(on file)</em> : <em>(optional)</em>}</span>
                      <KeyboardInput
                        value={childPhoneDraft[child.id] ?? child.phone ?? ""}
                        onChange={(event) => setChildPhoneDraft((prev) => ({ ...prev, [child.id]: event.target.value }))}
                        autoComplete="tel"
                        inputMode="tel"
                        placeholder="(415) 555-0100"
                        disabled={childPhoneWorkingId === child.id}
                      />
                    </label>
                    <button
                      className="inline-action"
                      disabled={childPhoneWorkingId === child.id}
                      onClick={() => void saveChildPhone(child.id)}
                    >
                      {childPhoneWorkingId === child.id ? "Saving…" : "Save phone"}
                    </button>
                    {childPhoneError && childPhoneWorkingId === child.id ? <div className="auth-error" role="alert">{childPhoneError}</div> : null}
                    <p className="helper-copy child-phone-help">Shown only to parents driving {child.first_name}.</p>
                  </div>
                  <label className="buddy-picker">
                    <span>Riding buddy</span>
                    <select
                      value={child.preferred_buddy_child_id ?? ""}
                      disabled={buddyWorkingId === child.id || childWorking}
                      onChange={(event) => void setBuddy(child.id, event.target.value || null)}
                      aria-label={`Riding buddy for ${child.first_name} ${child.last_name}`}
                    >
                      <option value="">None</option>
                      {groupChildren
                        .filter((c) => c.household_id !== child.household_id && c.id !== child.id)
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.first_name} {c.last_name}
                          </option>
                        ))}
                    </select>
                  </label>
                </div>
              )}
            </li>
          )) : (
            <li className="household-empty">No children added yet. Add your first child below.</li>
          )}
        </ul>
        <div className="household-form" data-testid="add-child-form">
          <div className="household-name-row">
            <label className="auth-field">
              <span>First name</span>
              <KeyboardInput
                value={newChildFirst}
                onChange={(event) => setNewChildFirst(event.target.value)}
                placeholder="First name"
                autoComplete="off"
              />
            </label>
            <label className="auth-field">
              <span>Last name</span>
              <KeyboardInput
                value={newChildLast}
                onChange={(event) => setNewChildLast(event.target.value)}
                placeholder="Last name"
                autoComplete="off"
              />
            </label>
          </div>
          {childError ? <div className="auth-error" role="alert">{childError}</div> : null}
          <button className="primary-button" disabled={childWorking} onClick={() => void addChild()}>
            {childWorking ? "Saving…" : "Add child"}
          </button>
        </div>
      </section>

      <section className="household-section" aria-labelledby="vehicle-section-heading">
        <div className="section-heading-row">
          <h2 id="vehicle-section-heading">Vehicles</h2>
          {!vehicleFormOpen ? (
            <button className="inline-action" disabled={vehicleWorking} onClick={openAddVehicleForm}>
              Add vehicle
            </button>
          ) : null}
        </div>
        <ul className="household-list" data-testid="vehicle-list">
          {householdVehicles.length === 0 && !vehicleFormOpen ? (
            <li className="household-list-row">
              <span className="household-empty">No vehicle yet. Add one if you plan to drive.</span>
            </li>
          ) : null}
          {householdVehicles.map((vehicle) => (
            <li key={vehicle.id} className="household-list-row">
              {editingVehicleId === vehicle.id && vehicleFormOpen ? (
                vehicleForm
              ) : (
                <div className="child-row-content">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <strong>{vehicle.label}</strong>
                    <span className="helper-copy">· {vehicle.child_passenger_capacity} seats</span>
                    <div className="household-row-actions" style={{ marginLeft: "auto" }}>
                      <button
                        className="inline-action"
                        disabled={vehicleWorking}
                        onClick={() => openEditVehicleForm(vehicle)}
                      >
                        Edit
                      </button>
                      <button
                        className="text-button household-remove"
                        disabled={vehicleWorking}
                        onClick={() => void removeVehicle(vehicle.id)}
                        aria-label={`Remove ${vehicle.label}`}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  {vehicle.notes ? <small className="helper-copy">{vehicle.notes}</small> : null}
                  {vehicle.default_driver_id && driverNameById.has(vehicle.default_driver_id) ? (
                    <small className="helper-copy">Driven by {driverNameById.get(vehicle.default_driver_id)}</small>
                  ) : null}
                </div>
              )}
            </li>
          ))}
          {vehicleFormOpen && !editingVehicleId ? (
            <li className="household-list-row">{vehicleForm}</li>
          ) : null}
        </ul>
      </section>

      <section className="household-section" aria-labelledby="standard-week-heading">
        <div className="section-heading-row">
          <h2 id="standard-week-heading">Standard week</h2>
        </div>
        <p className="household-static">Set your family's defaults for a normal school week. New weeks start with these — you can still adjust any week before submitting. Morning pickup is 8:40 AM from Midtown Terrace. Afternoon pickups are 4:20 PM and 5:15 PM from Presidio (Wednesdays have early dismissal at 2:10 PM) — pick a time, or choose "Either" if both work.</p>
        {driveDefaultsLoading || rideNeedsLoading ? (
          <p className="household-static">Loading…</p>
        ) : (
          <>
            {(setup?.children.length ?? 0) > 0 ? (
              <div className="standard-week-subsection">
                <h3 className="standard-week-label">Rides for</h3>
                <p className="standard-week-caption">Which days does your child need a ride? Tap to toggle each trip.</p>
                <RideNeedsGrid
                  children={setup?.children ?? []}
                  needs={rideNeeds}
                  onChange={setRideNeeds}
                  disabled={standardWeekSaving}
                />
              </div>
            ) : null}

            <div className="standard-week-subsection">
              <h3 className="standard-week-label">Your driving</h3>
              <p className="standard-week-caption">Tell us when you're available to drive.</p>
              <DrivePreferenceGrid
                preferences={driveDefaults}
                onChange={setDriveDefaults}
                hasVehicle={householdVehicles.length > 0}
                disabled={standardWeekSaving}
              />
              {householdVehicles.length === 0 ? (
                <p className="helper-copy">Add a vehicle above to unlock driving preferences.</p>
              ) : null}
            </div>

            {standardWeekError ? <div className="auth-error" role="alert">{standardWeekError}</div> : null}
            <button
              className="primary-button"
              disabled={standardWeekSaving}
              onClick={() => void saveStandardWeek()}
              data-testid="save-standard-week"
            >
              {standardWeekSaving ? "Saving…" : "Save standard week"}
            </button>
          </>
        )}
      </section>

      <section className="household-section" aria-labelledby="invite-section-heading">
        <div className="section-heading-row">
          <h2 id="invite-section-heading">Invite another parent</h2>
        </div>
        <p className="household-static">Share this code with another parent in your household. They&apos;ll sign in with their own Google account, then enter it once during setup.</p>
        {joinCode ? (
          <div className="join-code-card" data-testid="join-code-display">
            <small>Household join code</small>
            <strong>{joinCode}</strong>
          </div>
        ) : null}
        {codeError ? <div className="auth-error" role="alert">{codeError}</div> : null}
        {confirmNewCode ? (
          <div className="confirm-code-block" data-testid="confirm-new-code">
            <p className="confirm-code-warning">This will invalidate the old code. Anyone who hasn&apos;t joined yet will need the new one. Continue?</p>
            <div className="confirm-code-actions">
              <button className="primary-button" disabled={codeWorking} onClick={() => { void regenerateCode(); setConfirmNewCode(false); }}>
                {codeWorking ? "Generating…" : "Yes, get new code"}
              </button>
              <button className="text-button" disabled={codeWorking} onClick={() => setConfirmNewCode(false)}>Cancel</button>
            </div>
          </div>
        ) : (
          <button className="secondary-button" disabled={codeWorking} onClick={() => setConfirmNewCode(true)}>
            {joinCode ? "Get a new code" : "Get join code"}
          </button>
        )}
      </section>

      <section className="account-info">
        <span>Signed in with Google</span>
        <p>Your parent profile is separate from every other adult in your household, so driving availability and confirmations stay clear.</p>
      </section>
      <button className="secondary-button sign-out-button" disabled={working} onClick={onSignOut}>
        {working ? "Signing out…" : "Sign out"}
      </button>
    </div>
  );
}

type DirectoryEntry = {
  id: string;
  full_name: string;
  avatar_url: string | null;
  email: string | null;
  phone: string | null;
  share_phone: boolean;
  share_email: boolean;
  household_id: string;
  household_name: string;
  role: string;
};

function DirectoryScreen({
  groupId,
  repository,
  onBack,
  onOpenParent,
}: {
  groupId: string;
  repository: CarpoolRepository;
  onBack: () => void;
  onOpenParent: (parentId: string) => void;
}) {
  const [entries, setEntries] = useState<DirectoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    repository
      .listGroupDirectory(groupId)
      .then((rows) => {
        if (!mounted) return;
        setEntries(rows as DirectoryEntry[]);
        setError(null);
      })
      .catch((err) => {
        if (!mounted) return;
        setError(readableError(err));
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => { mounted = false; };
  }, [groupId, repository]);

  const byHousehold = new Map<string, DirectoryEntry[]>();
  for (const e of entries) {
    const list = byHousehold.get(e.household_id) ?? [];
    list.push(e);
    byHousehold.set(e.household_id, list);
  }
  const householdOrder = entries.map((e) => e.household_id).filter((hid, i, arr) => arr.indexOf(hid) === i);

  return (
    <div className="screen-content directory-screen" data-testid="directory-screen">
      <header className="subpage-header">
        <button className="icon-button" onClick={onBack} aria-label="Back"><Cross2Icon /></button>
        <div><span className="eyebrow">Carpool Crew</span><h1>Parent directory</h1></div>
      </header>

      {loading ? (
        <p className="helper-copy">Loading parents…</p>
      ) : error ? (
        <div className="auth-error" role="alert">{error}</div>
      ) : entries.length === 0 ? (
        <div className="empty-state"><p>No parents found in your carpool.</p></div>
      ) : (
        <div className="directory-list">
          {householdOrder.map((hid) => {
            const members = byHousehold.get(hid) ?? [];
            const householdName = members[0]?.household_name ?? "Household";
            return (
              <section key={hid} className="directory-household">
                <h2 className="directory-household-name">{householdName}</h2>
                {members.map((m) => (
                  <div key={m.id} className="directory-row" data-testid="directory-row">
                    <PhotoButton url={m.avatar_url} name={m.full_name} className="account-avatar directory-avatar" />
                    <div className="directory-row-info">
                      <button
                        className="directory-row-name"
                        data-testid={`directory-parent-${m.id}`}
                        onClick={() => onOpenParent(m.id)}
                      >
                        <strong>{m.full_name}</strong>
                        {m.role === "coordinator" ? <span className="role-badge">Admin</span> : null}
                        <ChevronRightIcon />
                      </button>
                      <div className="directory-row-contact">
                        {m.share_email && m.email ? (
                          <a href={`mailto:${m.email}`} className="directory-contact-item">{m.email}</a>
                        ) : (
                          <span className="directory-contact-item directory-contact-hidden">Email hidden</span>
                        )}
                        {m.share_phone && m.phone ? (
                          <a href={`tel:${m.phone.replace(/\s/g, "")}`} className="directory-contact-item">{m.phone}</a>
                        ) : (
                          <span className="directory-contact-item directory-contact-hidden">Phone hidden</span>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ParentDetailWrapper({
  parentId,
  groupId,
  groupChildren,
  repository,
  onBack,
  onMessage,
}: {
  parentId: string;
  groupId: string;
  groupChildren: Tables<"children">[];
  repository: CarpoolRepository;
  onBack: () => void;
  onMessage: (profileId: string) => Promise<void>;
}) {
  const [entry, setEntry] = useState<DirectoryEntry | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    repository
      .listGroupDirectory(groupId)
      .then((rows) => {
        if (!mounted) return;
        const found = (rows as DirectoryEntry[]).find((r) => r.id === parentId);
        setEntry(found ?? null);
      })
      .catch(() => { if (mounted) setEntry(null); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, [parentId, groupId, repository]);

  if (loading) {
    return (
      <div className="screen-content parent-detail-screen" data-testid="parent-detail-screen">
        <header className="subpage-header">
          <button className="icon-button" onClick={onBack} aria-label="Back"><Cross2Icon /></button>
          <div><span className="eyebrow">Loading…</span><h1>Parent</h1></div>
        </header>
        <p className="helper-copy">Loading…</p>
      </div>
    );
  }

  if (!entry) {
    return (
      <div className="screen-content parent-detail-screen" data-testid="parent-detail-screen">
        <header className="subpage-header">
          <button className="icon-button" onClick={onBack} aria-label="Back"><Cross2Icon /></button>
          <div><span className="eyebrow">Not found</span><h1>Parent</h1></div>
        </header>
        <p className="helper-copy">This parent is no longer in the directory.</p>
      </div>
    );
  }

  const householdChildren = groupChildren.filter((c) => c.household_id === entry.household_id);

  return (
    <ParentDetailScreen
      entry={entry}
      children={householdChildren}
      onBack={onBack}
      onMessage={onMessage}
    />
  );
}

function ParentDetailScreen({
  entry,
  children,
  onBack,
  onMessage,
}: {
  entry: DirectoryEntry;
  children: Tables<"children">[];
  onBack: () => void;
  onMessage: (profileId: string) => Promise<void>;
}) {
  const [messageWorking, setMessageWorking] = useState(false);
  const [messageError, setMessageError] = useState<string | null>(null);

  const handleMessage = async () => {
    if (messageWorking) return;
    setMessageWorking(true);
    setMessageError(null);
    try {
      await onMessage(entry.id);
    } catch (e) {
      setMessageError(e instanceof Error ? e.message : "Couldn't open the conversation.");
    } finally {
      setMessageWorking(false);
    }
  };

  return (
    <div className="screen-content parent-detail-screen" data-testid="parent-detail-screen">
      <header className="subpage-header">
        <button className="icon-button" onClick={onBack} aria-label="Back"><Cross2Icon /></button>
        <div><span className="eyebrow">{entry.household_name}</span><h1>{entry.full_name}</h1></div>
      </header>

      <div className="parent-detail-photo">
        <PhotoButton url={entry.avatar_url} name={entry.full_name} className="parent-detail-avatar" />
        {entry.role === "coordinator" ? <span className="role-badge role-badge--large">Admin</span> : null}
      </div>

      <section className="drive-detail-meta">
        <div className="drive-detail-row">
          <span className="drive-detail-label">Email</span>
          {entry.share_email && entry.email ? (
            <a href={`mailto:${entry.email}`} className="drive-detail-contact">{entry.email}</a>
          ) : (
            <strong className="drive-detail-hidden">Email hidden</strong>
          )}
        </div>
        <div className="drive-detail-row">
          <span className="drive-detail-label">Phone</span>
          {entry.share_phone && entry.phone ? (
            <a href={`tel:${entry.phone.replace(/\s/g, "")}`} className="drive-detail-contact">{entry.phone}</a>
          ) : (
            <strong className="drive-detail-hidden">Phone hidden</strong>
          )}
        </div>
      </section>

      <button
        className="primary-button parent-detail-message"
        onClick={() => void handleMessage()}
        disabled={messageWorking}
        data-testid="parent-detail-message"
      >
        <ChatBubbleIcon width="15" height="15" />
        {messageWorking ? "Opening…" : `Message ${entry.full_name.split(" ")[0]}`}
      </button>
      {messageError ? <div className="auth-error" role="alert">{messageError}</div> : null}

      <section className="drive-detail-children">
        <h2>Children ({children.length})</h2>
        {children.length === 0 ? (
          <p className="helper-copy">No children in this household.</p>
        ) : (
          <div className="child-photo-grid">
            {children.map((child) => (
              <div key={child.id} className="child-photo-card" data-testid="child-photo-card">
                <PhotoButton url={child.photo_url} name={`${child.first_name} ${child.last_name}`} className="child-photo-thumb" />
                <strong>{child.first_name} {child.last_name}</strong>
                {child.phone ? (
                  <a
                    href={`tel:${child.phone.replace(/\s/g, "")}`}
                    className="call-kid-link"
                    data-testid={`call-kid-${child.id}`}
                  >
                    <MobileIcon width="13" height="13" /> Call {child.first_name}
                  </a>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

const FAQ_SECTIONS: { title: string; items: { q: string; a: string }[] }[] = [
  {
    title: "Getting started",
    items: [
      {
        q: "How do I create a household?",
        a: "When you first sign in, the app walks you through onboarding: enter your name and phone, create a household, add your children, add a vehicle (if you'll drive), and set your standard week defaults. The whole process takes about five minutes.",
      },
      {
        q: "How do I join an existing household?",
        a: "If your co-parent already created a household, ask them for the 10-character join code on their Account screen. When you sign in for the first time, choose \"Join my household\" during onboarding and enter the code. Each parent uses their own Google account.",
      },
      {
        q: "How do I invite a co-parent?",
        a: "Open your Account screen and look for the join code. Share that code with your co-parent. They sign in with their own Google account and enter the code to join your household.",
      },
    ],
  },
  {
    title: "Your household profile",
    items: [
      {
        q: "How do I add or edit my children?",
        a: "Open the Account screen (tap your avatar in the top-right). You can add children, edit their names, upload a photo, and remove a child if they leave the carpool.",
      },
      {
        q: "What is a riding buddy?",
        a: "A riding buddy is a child from another family who your child prefers to ride with. When the scheduler assigns your child to a car, it tries to place them in the same car as their buddy. For best results, set the buddy preference in both directions — your child picks their buddy, and the buddy's parent picks your child back.",
      },
      {
        q: "How do I add a vehicle?",
        a: "On the Account screen, add a vehicle with a label (e.g., \"Honda Odyssey\") and the number of child passenger seats (1–12). A vehicle is required if you want to be considered as a driver.",
      },
      {
        q: "What are standard week defaults?",
        a: "During onboarding (and editable on the Account screen), you set which days your child typically needs rides and which days you're typically available to drive. When a new week is created, these defaults pre-fill your check-in so you don't start from scratch.",
      },
    ],
  },
  {
    title: "Weekly check-in",
    items: [
      {
        q: "When should I check in?",
        a: "Check in each week by Saturday. The coordinator generates the schedule on Sunday, so your check-in needs to be submitted before then. If you haven't checked in, you'll see a prompt on the Home tab to go to Next Week.",
      },
      {
        q: "How do I request rides for my child?",
        a: "On the Next Week tab, tap each AM or PM slot for each day your child needs a ride. The highlighted slots show which trips you're requesting. Tap again to toggle off.",
      },
      {
        q: "What does Prefer, Can, and Can't mean for driving?",
        a: "Prefer means you'd like to drive that trip. Can means you're available if needed. Can't means you cannot drive that trip. The scheduler prioritizes Prefer drivers first, then Can drivers if needed. You must have a vehicle on file to mark Prefer or Can.",
      },
      {
        q: "What if I can't drive at all?",
        a: "Set every trip to \"Can't\" on the Next Week tab. Your child can still ride — other parents will drive. You can also leave your vehicle off your profile entirely.",
      },
      {
        q: "Can I change my check-in after submitting?",
        a: "Yes, if the week hasn't started and the schedule hasn't been published yet. Tap \"Reopen\" on the Next Week tab to un-submit your check-in, make changes, and submit again. Once the schedule is published or the week starts, the check-in is locked.",
      },
    ],
  },
  {
    title: "The schedule",
    items: [
      {
        q: "How does the scheduling algorithm work?",
        a: "The scheduler (greedy-v1) assigns children to available drivers for each trip. For each car, it places the driver's own children first, then fills remaining seats with other children — prioritizing riding buddies and then alphabetical order. Drivers are selected based on: own children riding, preference (Prefer over Can), fewest drives so far this week, and then a deterministic tiebreak.",
      },
      {
        q: "What's the difference between a draft and a published schedule?",
        a: "A draft is a working version the coordinator can review and regenerate. Publishing locks the schedule for all families — everyone sees the final rosters and drivers get confirmation requests. Once published, the coordinator can regenerate if needed, which replaces the published version immediately.",
      },
      {
        q: "Who can generate and publish schedules?",
        a: "Only coordinators. The coordinator creates the week, generates the draft schedule, reviews it, and publishes it. If you're not a coordinator, you'll see the published schedule on the This Week tab but can't generate or publish.",
      },
    ],
  },
  {
    title: "Driver confirmation",
    items: [
      {
        q: "What does tentative mean?",
        a: "A tentative assignment means the scheduler has proposed you as the driver for that trip, but you haven't confirmed yet. You need to confirm or decline by the deadline (typically 7 PM Sunday).",
      },
      {
        q: "How do I confirm my drives?",
        a: "On the Home tab, tap \"Confirm all drives\" to confirm every tentative assignment at once, or tap \"Review\" to confirm or decline each trip individually. You'll see a confirmation dialog listing all trips before you commit.",
      },
      {
        q: "What happens if I decline a drive?",
        a: "If you decline, the children who were assigned to your car become uncovered. Their parents get a notification and can volunteer to cover the drive. The coordinator can also regenerate the schedule to reassign.",
      },
      {
        q: "What is the confirmation deadline?",
        a: "The deadline is shown on the Home screen (typically 7 PM Sunday). Please confirm or decline by the deadline so the coordinator knows the final roster. If you don't confirm, your assignment stays tentative.",
      },
    ],
  },
  {
    title: "Coverage problems",
    items: [
      {
        q: "What happens when my child's driver cancels?",
        a: "You'll see a decline alert on the Home screen showing which trip is affected. If you can drive, tap \"I can drive\" to volunteer. If you can't, contact the coordinator or wait for the schedule to be regenerated.",
      },
      {
        q: "What are uncovered riders?",
        a: "Uncovered riders are children who need a ride for a trip but don't have a driver assigned. They're shown on the This Week tab with amber chips listing each child's name. The coordinator should review these before publishing.",
      },
      {
        q: "How do I volunteer to cover a drive?",
        a: "When a drive is declined, affected families see an \"I can drive\" button on the Home screen. Tap it to volunteer — the app checks that your vehicle has enough seats for the assigned children.",
      },
    ],
  },
  {
    title: "Chat and Crewmate AI",
    items: [
      {
        q: "How does the Chat tab work?",
        a: "The Chat tab is for messaging other parents. The \"Everyone\" conversation includes every parent in the carpool. You can also start a private conversation from the parent directory, or create a group chat with a selection of parents using the + button.",
      },
      {
        q: "Who can see my conversations?",
        a: "Only the parents in a conversation can see it. The carpool coordinator can currently view and post in all conversations to help with coordination — this oversight can be turned off for the group later.",
      },
      {
        q: "What is Crewmate AI?",
        a: "Crewmate AI is the carpool assistant inside every conversation. It can answer schedule questions (\"who drives Wednesday?\") and propose changes when plans shift — like cancelling a ride, switching pickup times, or finding coverage for a drive.",
      },
      {
        q: "Can Crewmate AI change the schedule on its own?",
        a: "No. Crewmate AI only makes proposals — a card appears in the chat with a Confirm button. Nothing changes on the schedule unless a parent confirms it. The required parent is always the one the change affects.",
      },
      {
        q: "How do I stop chat notifications?",
        a: "Open a conversation and tap the bell icon in its header to mute it. Muted conversations still show unread counts in your inbox but won't send push notifications.",
      },
    ],
  },
  {
    title: "This Week tab",
    items: [
      {
        q: "How do I view different weeks?",
        a: "The This Week tab shows the active published schedule. Use the Next Week tab's Earlier and Later buttons to browse past and future weeks.",
      },
      {
        q: "What do the coverage indicators mean?",
        a: "The status strip at the top shows: covered trips, children who need rides (amber), and declined drives. Each trip shows the number of cars and, if there are uncovered children, their names in amber chips.",
      },
      {
        q: "Can I see who's in each car?",
        a: "Yes. On the This Week tab, tap any drive card to see the driver, vehicle, route, and all children assigned to that car. Child photos appear if they've been uploaded.",
      },
    ],
  },
  {
    title: "Notifications",
    items: [
      {
        q: "What do push notifications alert me about?",
        a: "You'll be notified when: a new schedule is published, your child's driver declines a drive, or another parent covers a drive your child needs.",
      },
      {
        q: "How do I enable push notifications?",
        a: "Tap \"Allow\" on the banner at the top of the Home screen. You'll be asked to grant notification permission. On iOS, you also need to add the app to your home screen for push to work.",
      },
      {
        q: "Why does iOS need Add to Home Screen?",
        a: "iOS Safari doesn't support web push notifications directly. You need to add the app to your home screen (Share → Add to Home Screen) and launch it from there to receive push notifications.",
      },
    ],
  },
  {
    title: "Parent directory",
    items: [
      {
        q: "Who appears in the parent directory?",
        a: "All active parents in your carpool group, grouped by household. Coordinators are marked with an Admin badge.",
      },
      {
        q: "Why is someone's phone or email hidden?",
        a: "Each parent controls whether their phone and email are visible to other families. If they've turned off sharing in their Account settings, you'll see \"Phone hidden\" or \"Email hidden\" instead of their contact info.",
      },
      {
        q: "How do I show my contact info to other families?",
        a: "Open the Account screen and toggle the sharing switches next to your phone number and email. Sharing is on by default — you can turn it off if you prefer not to share.",
      },
    ],
  },
  {
    title: "Account",
    items: [
      {
        q: "How do I sign out?",
        a: "Tap your avatar in the top-right, then scroll to the bottom of the Account screen and tap \"Sign out.\" This returns you to the sign-in screen.",
      },
      {
        q: "Do both parents need separate accounts?",
        a: "Yes. Each parent signs in with their own Google account and joins the same household using the join code. This way each parent has their own profile, can check in independently, and receives their own notifications.",
      },
    ],
  },
];

function FaqScreen({ onBack }: { onBack: () => void }) {
  return (
    <div className="screen-content faq-screen" data-testid="faq-screen">
      <header className="subpage-header">
        <button className="icon-button" onClick={onBack} aria-label="Back"><Cross2Icon /></button>
        <div><span className="eyebrow">Carpool Crew</span><h1>FAQ</h1></div>
      </header>
      <div className="faq-list">
        {FAQ_SECTIONS.map((section) => (
          <section className="faq-section" key={section.title}>
            <h2 className="faq-section-title">{section.title}</h2>
            {section.items.map((item, idx) => (
              <div className="faq-item" key={idx}>
                <p className="faq-question">{item.q}</p>
                <p className="faq-answer">{item.a}</p>
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}

function DriveDetailScreen({
  entry,
  trip,
  serviceDate,
  onBack,
  householdId,
  isCoordinator,
  onRemoveChild,
  driveStatuses,
  timezone,
  currentProfileId,
  onSetDriverOnMyWay,
  onSetRiderReady,
  onReassignDrive,
  pendingOutgoingRequest,
  onCancelReassignment,
  profileById,
  adminRoster,
  onAdminReassign,
  onSwitchAfternoonTrip,
  siblingTripLabel,
  siblingTripAvailable,
  onMessageDriver,
  onMessageParents,
  messageParentsWorking,
  messageParentsError,
  customJoinChildren,
  customSeatsRemaining,
  onJoinCustomDrive,
  onCancelCustomDrive,
}: {
  entry: ScheduleRosterEntry;
  trip: Tables<"trips">;
  serviceDate: string;
  onBack: () => void;
  householdId: string | null;
  isCoordinator: boolean;
  onRemoveChild: (childId: string, driverAssignmentId: string, childName: string) => Promise<void>;
  driveStatuses: DriveStatusEntry[];
  timezone: string;
  currentProfileId: string | null;
  onSetDriverOnMyWay?: () => void;
  onSetRiderReady?: (childId: string) => void;
  onReassignDrive?: (assignmentId: string) => void;
  pendingOutgoingRequest?: ReassignmentRequestRow | null;
  onCancelReassignment?: (requestId: string) => void;
  profileById?: Map<string, { full_name: string }>;
  adminRoster?: { children: Tables<"children">[]; vehicles: Tables<"vehicles">[]; profiles: { id: string; full_name: string; avatar_url: string | null }[]; memberships: Tables<"memberships">[] } | null;
  onAdminReassign?: (assignmentId: string, driverProfileId: string, vehicleId: string) => Promise<void>;
  onSwitchAfternoonTrip?: (childId: string, driverAssignmentId: string) => Promise<void>;
  siblingTripLabel?: string;
  siblingTripAvailable?: boolean;
  onMessageDriver?: (driverProfileId: string) => Promise<void>;
  onMessageParents?: () => void;
  messageParentsWorking?: boolean;
  messageParentsError?: string | null;
  customJoinChildren?: Tables<"children">[];
  customSeatsRemaining?: number;
  onJoinCustomDrive?: (childId: string) => Promise<void>;
  onCancelCustomDrive?: () => Promise<void>;
}) {
  const dateLabel = new Date(serviceDate + "T00:00:00").toLocaleDateString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
  });
  const directionLabel = trip.direction === "morning" ? "Morning" : `Afternoon · ${formatMeetingTime(trip.meeting_time)}`;
  const driverName = entry.driverProfile.full_name;
  const driverAvatarUrl = entry.driverProfile.avatar_url;
  const vehicleLabel = entry.vehicle.label;
  const seats = entry.vehicle.child_passenger_capacity;
  const children = entry.children;
  const isUserDriving = currentProfileId === entry.driverAssignment.driver_profile_id;
  const driverStatus = driveStatuses.find(s => s.child_id === null);
  const withinWindow = isWithinStatusWindow(trip.service_date, trip.meeting_time, timezone);

  const [confirmRemoveChildId, setConfirmRemoveChildId] = useState<string | null>(null);
  const [removeWorking, setRemoveWorking] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [switchWorking, setSwitchWorking] = useState(false);
  const [messageWorking, setMessageWorking] = useState(false);
  const [messageError, setMessageError] = useState<string | null>(null);
  const [joinWorking, setJoinWorking] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [confirmCancelCustom, setConfirmCancelCustom] = useState(false);

  const handleMessageDriver = async () => {
    if (!onMessageDriver || messageWorking) return;
    setMessageWorking(true);
    setMessageError(null);
    try {
      await onMessageDriver(entry.driverAssignment.driver_profile_id);
    } catch (e) {
      setMessageError(e instanceof Error ? e.message : "Couldn't open the conversation.");
    } finally {
      setMessageWorking(false);
    }
  };

  return (
    <div className="screen-content drive-detail-screen" data-testid="drive-detail-screen">
      <header className="subpage-header">
        <button className="icon-button" onClick={onBack} aria-label="Back"><Cross2Icon /></button>
        <div><span className="eyebrow">{dateLabel}</span><h1>{directionLabel} drive{trip.slot === "custom" ? <span className="extra-drive-chip extra-drive-chip--header">Extra drive</span> : null}</h1></div>
      </header>

      <section className="drive-detail-meta">
        <div className="drive-detail-row">
          <span className="drive-detail-label">Time</span>
          <strong>{formatMeetingTime(trip.meeting_time)}</strong>
        </div>
        <div className="drive-detail-row">
          <span className="drive-detail-label">Route</span>
          <strong>{trip.origin} → {trip.destination}</strong>
        </div>
        <div className="drive-detail-row">
          <span className="drive-detail-label">Vehicle</span>
          <strong>{vehicleLabel} · {seats} seats</strong>
        </div>
        <div className="drive-detail-row">
          <span className="drive-detail-label">Status</span>
          {entry.driverAssignment.status === "tentative" ? (
            <strong className="roster-status roster-status--tentative">Tentative — awaiting driver confirmation</strong>
          ) : entry.driverAssignment.status === "confirmed" ? (
            <strong className="roster-status roster-status--confirmed">Confirmed</strong>
          ) : (
            <strong className="roster-status roster-status--declined">{entry.driverAssignment.status}</strong>
          )}
        </div>
      </section>

      <section className="drive-detail-driver--large">
        <PhotoButton url={driverAvatarUrl} name={driverName} className="child-photo-thumb" />
        <strong>{driverName}</strong>
        {onMessageDriver && !isUserDriving ? (
          <button
            className="drive-message-driver"
            onClick={() => void handleMessageDriver()}
            disabled={messageWorking}
            data-testid="drive-message-driver"
          >
            <ChatBubbleIcon width="13" height="13" />
            {messageWorking ? "Opening…" : `Message ${driverName.split(" ")[0]}`}
          </button>
        ) : null}
        {messageError ? <div className="auth-error" role="alert">{messageError}</div> : null}
        {withinWindow && driverStatus ? (
          <span className="drive-status-line">
            <span className="drive-status-dot drive-status-dot--green" /> On my way · {new Date(driverStatus.set_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: timezone })}
          </span>
        ) : withinWindow && isUserDriving && onSetDriverOnMyWay ? (
          <button
            className="on-my-way-button"
            data-testid={`on-my-way-${entry.driverAssignment.id}`}
            onClick={onSetDriverOnMyWay}
          >
            I'm on my way
          </button>
        ) : withinWindow ? (
          <span className="drive-status-line">
            <span className="drive-status-dot drive-status-dot--orange" /> Not started yet
          </span>
        ) : null}
      </section>

      <section className="drive-detail-children">
        <h2>Children on this drive ({children.length})</h2>
        {onMessageParents ? (
          <div className="drive-card-message-row">
            <button
              className="drive-message-parents"
              data-testid="drive-detail-message-parents"
              onClick={onMessageParents}
              disabled={messageParentsWorking}
            >
              <ChatBubbleIcon width="13" height="13" />
              {messageParentsWorking ? "Opening…" : "Message parents"}
            </button>
            {messageParentsError ? <span className="drive-card-message-error" role="alert">{messageParentsError}</span> : null}
          </div>
        ) : null}
        {removeError ? <div className="auth-error" role="alert">{removeError}</div> : null}
        {children.length === 0 ? (
          <p className="helper-copy">No children assigned to this drive.</p>
        ) : (
          <div className="child-status-list">
            {children.map((child) => {
              const canRemove = isCoordinator || child.household_id === householdId;
              const isConfirming = confirmRemoveChildId === child.id;
              const childStatus = driveStatuses.find(s => s.child_id === child.id);
              const isMyChild = child.household_id === householdId;

              return (
                <div key={child.id} className="child-status-row" data-testid="child-photo-card">
                  {canRemove && !isConfirming && (
                    <button
                      className="child-remove-x"
                      data-testid={`remove-child-x-${child.id}`}
                      onClick={() => setConfirmRemoveChildId(child.id)}
                      aria-label={`Remove ${child.first_name} from this drive`}
                    >
                      <Cross2Icon width="12" height="12" />
                    </button>
                  )}
                  {isConfirming ? (
                    <div className="child-remove-confirm" data-testid={`remove-child-confirm-${child.id}`}>
                      <PhotoButton url={child.photo_url} name={`${child.first_name} ${child.last_name}`} className="child-photo-thumb" />
                      <strong>{child.first_name} {child.last_name}</strong>
                      <p className="child-remove-warning">
                        Remove {child.first_name} from this drive?
                        {" "}{driverName}{isCoordinator ? " and the family" : ""} will be notified.
                      </p>
                      <div className="child-remove-actions">
                        <button
                          className="decline-button"
                          data-testid={`confirm-remove-child-${child.id}`}
                          disabled={removeWorking}
                          onClick={async () => {
                            setRemoveWorking(true);
                            setRemoveError(null);
                            try {
                              await onRemoveChild(child.id, entry.driverAssignment.id, `${child.first_name} ${child.last_name}`);
                              setConfirmRemoveChildId(null);
                            } catch (e) {
                              setRemoveError(e instanceof Error ? e.message : "Failed to remove child from drive");
                            } finally {
                              setRemoveWorking(false);
                            }
                          }}
                        >
                          {removeWorking ? "Removing…" : "Yes, remove"}
                        </button>
                        <button
                          className="text-button"
                          disabled={removeWorking}
                          onClick={() => setConfirmRemoveChildId(null)}
                        >
                          Keep {child.first_name}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <PhotoButton url={child.photo_url} name={`${child.first_name} ${child.last_name}`} className="child-photo-thumb" />
                      <div className="child-status-info">
                        <strong>{child.first_name} {child.last_name}</strong>
                        {child.phone ? (
                          <a
                            href={`tel:${child.phone.replace(/\s/g, "")}`}
                            className="call-kid-link"
                            data-testid={`call-kid-${child.id}`}
                          >
                            <MobileIcon width="13" height="13" /> Call {child.first_name}
                          </a>
                        ) : null}
                      </div>
                      <div className="child-status-actions">
                        {/* Rider "on my way" is morning-only — afternoon
                            kids are all at school together. */}
                        {withinWindow && trip.direction === "morning" && childStatus ? (
                          <span className="drive-status-line" data-testid={`rider-ready-${child.id}`}>
                            <span className="drive-status-dot drive-status-dot--green" /> On my way
                          </span>
                        ) : withinWindow && trip.direction === "morning" && isMyChild && onSetRiderReady ? (
                          <button
                            className="rider-ready-button"
                            data-testid={`mark-ready-${child.id}`}
                            onClick={() => onSetRiderReady(child.id)}
                          >
                            I'm on my way
                          </button>
                        ) : withinWindow && trip.direction === "morning" ? (
                          <span className="drive-status-line">
                            <span className="drive-status-dot drive-status-dot--orange" /> Not yet
                          </span>
                        ) : null}
                      </div>
                    </>
                  )}
                  {isMyChild && trip.direction === "afternoon" && onSwitchAfternoonTrip && siblingTripLabel ? (
                    <button
                      className="secondary-button child-switch-button"
                      data-testid={`switch-afternoon-${child.id}`}
                      disabled={switchWorking || !siblingTripAvailable}
                      onClick={async () => {
                        setSwitchWorking(true);
                        setRemoveError(null);
                        try {
                          await onSwitchAfternoonTrip(child.id, entry.driverAssignment.id);
                        } catch (e) {
                          setRemoveError(e instanceof Error ? e.message : "Failed to switch drive time");
                        } finally {
                          setSwitchWorking(false);
                        }
                      }}
                      type="button"
                    >
                      {switchWorking ? "Switching…" : siblingTripAvailable ? `Switch to ${siblingTripLabel}` : `${siblingTripLabel} cars are full`}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {trip.slot === "custom" && (customSeatsRemaining ?? 0) > 0 && customJoinChildren && customJoinChildren.length > 0 && onJoinCustomDrive ? (
          <div className="custom-join-block" data-testid="custom-join-block">
            <h3>Add a child to this extra drive</h3>
            <p className="helper-copy">{customSeatsRemaining} seat{customSeatsRemaining === 1 ? "" : "s"} remaining — first come, first served.</p>
            {joinError ? <div className="auth-error" role="alert">{joinError}</div> : null}
            <div className="offer-chip-row">
              {customJoinChildren.map((child) => (
                <button
                  key={child.id}
                  type="button"
                  className="secondary-button custom-join-child"
                  data-testid={`custom-join-${child.id}`}
                  disabled={joinWorking}
                  onClick={async () => {
                    setJoinWorking(true);
                    setJoinError(null);
                    try {
                      await onJoinCustomDrive(child.id);
                    } catch (e) {
                      setJoinError(e instanceof Error ? e.message : "Failed to add child to this drive");
                    } finally {
                      setJoinWorking(false);
                    }
                  }}
                >
                  {joinWorking ? "Adding…" : `Add ${child.first_name}`}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </section>

      {isUserDriving && entry.driverAssignment.status === "confirmed" && onReassignDrive ? (
        pendingOutgoingRequest ? (
          <section className="reassignment-pending" data-testid="reassignment-pending">
            <p>
              Reassignment requested — waiting for {profileById?.get(pendingOutgoingRequest.target_profile_id)?.full_name ?? "parent"}
            </p>
            {onCancelReassignment ? (
              <button
                className="secondary-button"
                data-testid="cancel-reassignment"
                onClick={() => onCancelReassignment(pendingOutgoingRequest.id)}
                type="button"
              >
                Cancel request
              </button>
            ) : null}
          </section>
        ) : (
          <section className="drive-detail-reassign">
            <button
              className="secondary-button"
              data-testid="reassign-drive-button"
              onClick={() => onReassignDrive(entry.driverAssignment.id)}
              type="button"
            >
              Reassign this drive
            </button>
          </section>
        )
      ) : null}

      {trip.slot === "custom" && onCancelCustomDrive && (isUserDriving || isCoordinator) ? (
        <section className="custom-cancel-block">
          {confirmCancelCustom ? (
            <div className="child-remove-confirm" data-testid="cancel-custom-drive-confirm">
              <p className="child-remove-warning">
                Cancel this extra drive? Families with kids on it will be notified and their children will need a new ride.
              </p>
              <div className="child-remove-actions">
                <button
                  className="decline-button"
                  data-testid="confirm-cancel-custom-drive"
                  onClick={() => {
                    setConfirmCancelCustom(false);
                    void onCancelCustomDrive();
                  }}
                >
                  Yes, cancel this drive
                </button>
                <button className="text-button" onClick={() => setConfirmCancelCustom(false)}>
                  Keep the drive
                </button>
              </div>
            </div>
          ) : (
            <button
              className="decline-button"
              data-testid="cancel-custom-drive"
              onClick={() => setConfirmCancelCustom(true)}
            >
              Cancel this extra drive
            </button>
          )}
        </section>
      ) : null}

      {isCoordinator && adminRoster && onAdminReassign && entry.driverAssignment.status !== "declined" && entry.driverAssignment.status !== "released" ? (
        <AdminReassignSection
          entry={entry}
          adminRoster={adminRoster}
          currentDriverId={entry.driverAssignment.driver_profile_id}
          onReassign={onAdminReassign}
        />
      ) : null}
    </div>
  );
}

function AdminReassignSection({
  entry,
  adminRoster,
  currentDriverId,
  onReassign,
}: {
  entry: ScheduleRosterEntry;
  adminRoster: { children: Tables<"children">[]; vehicles: Tables<"vehicles">[]; profiles: { id: string; full_name: string; avatar_url: string | null }[]; memberships: Tables<"memberships">[] };
  currentDriverId: string;
  onReassign: (assignmentId: string, driverProfileId: string, vehicleId: string) => Promise<void>;
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const riderCount = entry.children.length;

  const eligibleParents = useMemo(() => {
    return adminRoster.memberships
      .filter((m) => m.status === "active" && m.profile_id !== currentDriverId)
      .map((m) => {
        const profile = adminRoster.profiles.find((p) => p.id === m.profile_id);
        const vehicle = resolveDriverVehicle(
        adminRoster.vehicles.filter((v) => v.household_id === m.household_id),
        m.profile_id,
      );
        if (!profile || !vehicle) return null;
        if (vehicle.child_passenger_capacity < riderCount) return null;
        return { profile, vehicle };
      })
      .filter((p): p is { profile: { id: string; full_name: string; avatar_url: string | null }; vehicle: Tables<"vehicles"> } => p !== null)
      .sort((a, b) => a.profile.full_name.localeCompare(b.profile.full_name));
  }, [adminRoster, currentDriverId, riderCount]);

  const handleReassign = async (driverProfileId: string, vehicleId: string) => {
    setWorking(true);
    setError(null);
    try {
      await onReassign(entry.driverAssignment.id, driverProfileId, vehicleId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to reassign drive");
    } finally {
      setWorking(false);
    }
  };

  return (
    <section className="admin-reassign-section" data-testid="admin-reassign-section">
      <h2 className="admin-reassign-heading">Admin — Reassign driver</h2>
      <p className="admin-reassign-current">Current driver: <strong>{entry.driverProfile.full_name}</strong> ({entry.vehicle.label})</p>
      {error ? <div className="auth-error" role="alert">{error}</div> : null}
      {eligibleParents.length === 0 ? (
        <p className="helper-copy">No other parents with a vehicle that fits {riderCount} rider{riderCount !== 1 ? "s" : ""}.</p>
      ) : (
        <div className="admin-reassign-list">
          {eligibleParents.map(({ profile, vehicle }) => (
            <button
              key={profile.id}
              className="admin-reassign-target"
              data-testid={`admin-reassign-${profile.id}`}
              disabled={working}
              onClick={() => void handleReassign(profile.id, vehicle.id)}
              type="button"
            >
              <span className="admin-reassign-name">{profile.full_name}</span>
              <span className="admin-reassign-vehicle">{vehicle.label} · {vehicle.child_passenger_capacity} seats</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function ReassignmentPickerScreen({
  assignmentId,
  entry,
  trip,
  serviceDate,
  roster,
  currentProfileId,
  currentHouseholdId,
  onBack,
  onRequest,
  onCancelReassignment,
  pendingOutgoingRequest,
  profileById,
  working,
  error,
}: {
  assignmentId: string;
  entry: ScheduleRosterEntry;
  trip: Tables<"trips">;
  serviceDate: string;
  roster: { children: Tables<"children">[]; vehicles: Tables<"vehicles">[]; profiles: { id: string; full_name: string; avatar_url: string | null }[]; memberships: Tables<"memberships">[] } | null;
  currentProfileId: string | null;
  currentHouseholdId: string | null;
  onBack: () => void;
  onRequest: (assignmentId: string, targetProfileId: string) => void;
  onCancelReassignment: (requestId: string) => void;
  pendingOutgoingRequest: ReassignmentRequestRow | null;
  profileById: Map<string, { full_name: string; avatar_url: string | null }>;
  working: boolean;
  error: string | null;
}) {
  const dateLabel = new Date(serviceDate + "T00:00:00").toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
  const directionLabel = trip.direction === "morning" ? "Morning" : `Afternoon · ${formatMeetingTime(trip.meeting_time)}`;
  const kidsCount = entry.children.length;

  const eligible = useMemo(() => {
    if (!roster || !currentHouseholdId) return [];
    const riderHouseholdIds = new Set(entry.children.map((c) => c.household_id));
    const targetProfileIds = new Set<string>();
    for (const m of roster.memberships) {
      if (m.status !== "active") continue;
      if (riderHouseholdIds.has(m.household_id) || m.household_id === currentHouseholdId) {
        if (m.profile_id !== currentProfileId) targetProfileIds.add(m.profile_id);
      }
    }
    return Array.from(targetProfileIds).map((pid) => {
      const profile = roster.profiles.find((p) => p.id === pid);
      const householdId = roster.memberships.find((m) => m.profile_id === pid && m.status === "active")?.household_id;
      const vehicle = roster.vehicles
        .filter((v) => v.active && v.household_id === householdId)
        .sort((a, b) => b.child_passenger_capacity - a.child_passenger_capacity)[0];
      const isRiderParent = householdId ? riderHouseholdIds.has(householdId) : false;
      const isOwnHousehold = householdId === currentHouseholdId;
      return {
        profileId: pid,
        fullName: profile?.full_name ?? "Unknown",
        avatarUrl: profile?.avatar_url ?? null,
        vehicleLabel: vehicle?.label ?? "No vehicle",
        vehicleCapacity: vehicle?.child_passenger_capacity ?? 0,
        hasEnoughSeats: vehicle ? vehicle.child_passenger_capacity >= kidsCount : false,
        isRiderParent,
        isOwnHousehold,
      };
    }).filter((t) => t.hasEnoughSeats).sort((a, b) => a.fullName.localeCompare(b.fullName));
  }, [roster, currentHouseholdId, currentProfileId, entry.children, kidsCount]);

  return (
    <div className="screen-content drive-detail-screen" data-testid="reassignment-picker">
      <header className="subpage-header">
        <button className="icon-button" onClick={onBack} aria-label="Back"><Cross2Icon /></button>
        <div><span className="eyebrow">{dateLabel}</span><h1>Reassign drive</h1></div>
      </header>

      <section className="drive-detail-meta">
        <div className="drive-detail-row">
          <span className="drive-detail-label">Trip</span>
          <strong>{directionLabel}</strong>
        </div>
        <div className="drive-detail-row">
          <span className="drive-detail-label">Kids</span>
          <strong>{kidsCount} on this drive</strong>
        </div>
      </section>

      {error ? <div className="auth-error">{error}</div> : null}

      {pendingOutgoingRequest ? (
        <section className="reassignment-pending">
          <p>
            Reassignment requested — waiting for {profileById.get(pendingOutgoingRequest.target_profile_id)?.full_name ?? "parent"}
          </p>
          <button
            className="secondary-button"
            data-testid="cancel-reassignment-picker"
            onClick={() => onCancelReassignment(pendingOutgoingRequest.id)}
            disabled={working}
            type="button"
          >
            Cancel request
          </button>
        </section>
      ) : eligible.length === 0 ? (
        <section className="drive-detail-meta">
          <p style={{ fontSize: "15px", lineHeight: "1.6", color: "var(--ink-soft)" }}>
            No eligible parents — no other parents on this drive have a vehicle with enough seats.
          </p>
        </section>
      ) : (
        <section className="reassignment-targets">
          <h2 style={{ fontSize: "16px", margin: "0 0 8px" }}>Choose a parent to take over</h2>
          {eligible.map((target) => (
            <div className="reassignment-target" key={target.profileId} data-testid={`reassign-target-${target.profileId}`}>
              <div className="reassignment-target-info">
                <strong>{target.fullName}</strong>
                <span style={{ fontSize: "13px", color: "var(--ink-soft)" }}>
                  {target.vehicleLabel} · {target.vehicleCapacity} seats
                  {target.isRiderParent ? " · On this drive" : target.isOwnHousehold ? " · Your household" : ""}
                </span>
              </div>
              <button
                className="primary-button"
                data-testid={`request-reassign-${target.profileId}`}
                onClick={() => onRequest(assignmentId, target.profileId)}
                disabled={working}
                type="button"
              >
                Request
              </button>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

export default function Prototype() {
  const supabase = useMemo(() => getSupabaseClient(), []);
  const repository = useMemo(() => new CarpoolRepository(supabase), [supabase]);
  const [session, setSession] = useState<Session | null>(null);
  const [authInitialized, setAuthInitialized] = useState(false);
  const [identity, setIdentity] = useState<IdentityState | null>(null);
  const [identityLoading, setIdentityLoading] = useState(false);
  const [householdSetup, setHouseholdSetup] = useState<HouseholdSetup | null>(null);
  const [householdLoading, setHouseholdLoading] = useState(false);
  const [householdError, setHouseholdError] = useState<string | null>(null);
  const [groupChildren, setGroupChildren] = useState<Tables<"children">[]>([]);
  const [weekData, setWeekData] = useState<WeekWithTrips | null>(null);
  const [weekLoading, setWeekLoading] = useState(false);
  const [weekError, setWeekError] = useState<string | null>(null);
  const [planWeekData, setPlanWeekData] = useState<WeekWithTrips | null>(null);
  const [planWeekLoading, setPlanWeekLoading] = useState(false);
  const [planWeekError, setPlanWeekError] = useState<string | null>(null);
  const [allWeeks, setAllWeeks] = useState<Tables<"weeks">[]>([]);
  const [selectedPlanWeekId, setSelectedPlanWeekId] = useState<string | null>(null);
  const [planViewWeekData, setPlanViewWeekData] = useState<WeekWithTrips | null>(null);
  const [planViewWeekLoading, setPlanViewWeekLoading] = useState(false);
  const [checkin, setCheckin] = useState<Tables<"weekly_checkins"> | null>(null);
  const [checkinDetails, setCheckinDetails] = useState<CheckinDetails | null>(null);
  const [checkinLoading, setCheckinLoading] = useState(false);
  const [checkinError, setCheckinError] = useState<string | null>(null);
  const [overview, setOverview] = useState<WeekOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [schedule, setSchedule] = useState<ScheduleVersionWithRosters | null>(null);
  const [homeSchedule, setHomeSchedule] = useState<ScheduleVersionWithRosters | null>(null);
  const [publishedWeek, setPublishedWeek] = useState<WeekWithTrips | null>(null);
  const [publishedSchedule, setPublishedSchedule] = useState<ScheduleVersionWithRosters | null>(null);
  const [publishedLoading, setPublishedLoading] = useState(false);
  const [planWeekLockedMap, setPlanWeekLockedMap] = useState<Record<string, boolean>>({});
  const [scheduleLoading, setScheduleLoading] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [generateWarning, setGenerateWarning] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [confirmPublish, setConfirmPublish] = useState(false);
  const [confirmAllOpen, setConfirmAllOpen] = useState(false);
  const [myAssignments, setMyAssignments] = useState<MyDriverAssignment[]>([]);
  const [assignmentsLoading, setAssignmentsLoading] = useState(true);
  const [assignmentsError, setAssignmentsError] = useState<string | null>(null);
  const [declinedAlerts, setDeclinedAlerts] = useState<DeclinedDriveAlert[]>([]);
  const [uncoveredAlerts, setUncoveredAlerts] = useState<UncoveredChildAlert[]>([]);
  const [volunteerWorking, setVolunteerWorking] = useState(false);
  const [volunteerError, setVolunteerError] = useState<string | null>(null);
  const [driveStatuses, setDriveStatuses] = useState<Map<string, DriveStatusEntry[]>>(new Map());
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmWorking, setConfirmWorking] = useState(false);
  const [pushSubscribing, setPushSubscribing] = useState(false);
  const [iosInstallDismissed, setIOSInstallDismissed] = useState(false);
  const [creatingWeek, setCreatingWeek] = useState(false);
  const [createWeekError, setCreateWeekError] = useState<string | null>(null);
  const [authWorking, setAuthWorking] = useState(false);
  const [authError, setAuthError] = useState<string | null>(() => oauthErrorFromLocation());
  const [activeTab, setActiveTab] = useState<AppTab>("home");
  const [todayDate, setTodayDate] = useState(() => todayInTimezone());
  const [reviewOpen, setReviewOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [directoryParentId, setDirectoryParentId] = useState<string | null>(null);
  const [driveDetailId, setDriveDetailId] = useState<string | null>(null);
  const [faqOpen, setFaqOpen] = useState(false);
  const [chatThreadId, setChatThreadId] = useState<string | null>(null);
  const [chatUnreadCount, setChatUnreadCount] = useState(0);
  const [chatInboxKey, setChatInboxKey] = useState(0);
  const [chatThreadFromLink, setChatThreadFromLink] = useState<string | null>(null);
  const [pushPermissionShown, setPushPermissionShown] = useState(false);
  // DB-truth: does this profile have any push subscriptions? When 0, the
  // notification banners re-appear even after dismissal — localStorage only
  // suppresses within the current visit, not permanently.
  const [hasPushSubscriptions, setHasPushSubscriptions] = useState<boolean | null>(null);
  const [adminDeclinedAlerts, setAdminDeclinedAlerts] = useState<DeclinedDriveAlert[]>([]);
  const [adminRoster, setAdminRoster] = useState<{ children: Tables<"children">[]; vehicles: Tables<"vehicles">[]; profiles: { id: string; full_name: string; avatar_url: string | null }[]; memberships: Tables<"memberships">[] } | null>(null);
  const [adminAssignTarget, setAdminAssignTarget] = useState<{ tripId: string; versionId: string } | null>(null);
  const [manualAssignWorking, setManualAssignWorking] = useState(false);
  const [manualAssignError, setManualAssignError] = useState<string | null>(null);
  const [reassignDriveId, setReassignDriveId] = useState<string | null>(null);
  const [reassignRoster, setReassignRoster] = useState<{ children: Tables<"children">[]; vehicles: Tables<"vehicles">[]; profiles: { id: string; full_name: string; avatar_url: string | null }[]; memberships: Tables<"memberships">[] } | null>(null);
  const [pendingIncomingReassignments, setPendingIncomingReassignments] = useState<ReassignmentRequestRow[]>([]);
  const [pendingOutgoingReassignment, setPendingOutgoingReassignment] = useState<ReassignmentRequestRow | null>(null);
  const [reassignWorking, setReassignWorking] = useState(false);
  const [reassignError, setReassignError] = useState<string | null>(null);
  const [offerSheetOpen, setOfferSheetOpen] = useState(false);
  const [offerWorking, setOfferWorking] = useState(false);
  const [offerError, setOfferError] = useState<string | null>(null);
  const [overlapPrompt, setOverlapPrompt] = useState<{
    childId: string;
    childName: string;
    otherLabel: string;
    otherAssignmentId: string;
  } | null>(null);
  const [overlapWorking, setOverlapWorking] = useState(false);
  const [overlapError, setOverlapError] = useState<string | null>(null);

  // Register for push and network-first navigation. The browser handles
  // update checks, and the worker can take control of this page in place.
  // Reloading on controllerchange can restart startup repeatedly on iOS.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    void navigator.serviceWorker.register("/sw.js").catch((err) => {
      console.error("[carpool] Service worker registration failed:", err);
    });
  }, []);

// Chat deep link: push notifications carry `/#thread=<id>` (the sw.js
// notificationclick handler navigates to the notification's URL). Parse
// once on mount and open the thread when identity is ready. sessionStorage
// preserves the pending link across a refresh (see consumeChatDeepLink).
useEffect(() => {
  const threadParam = consumeChatDeepLink();
  if (threadParam) {
    setChatThreadFromLink(threadParam);
  }
}, []);

useEffect(() => {
  if (!chatThreadFromLink || !identity?.membership) return;
  setChatThreadFromLink(null);
  try { sessionStorage.removeItem(CHAT_DEEP_LINK_KEY); } catch { /* storage unavailable */ }
  // Consume the hash when opening the thread so an earlier refresh keeps
  // the deep link. The query string is preserved because
  // the ?testAuth bypass (and OAuth returns) read it.
  window.history.replaceState({}, document.title, window.location.pathname + window.location.search);
  setActiveTab("chat");
setChatThreadId(chatThreadFromLink);
  }, [chatThreadFromLink, identity?.membership]);

  // Service worker handoff: tapping a chat notification while the app is
  // already running (suspended in the background) can't navigate on iOS —
  // WindowClient.navigate() is unimplemented in WebKit — so sw.js focuses
  // the app and postMessages the thread id instead. The existing
  // chatThreadFromLink apply-effect opens it once identity is ready.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onServiceWorkerMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; threadId?: string } | null;
      if (data?.type === "chat-open-thread" && data.threadId) {
        setChatThreadFromLink(data.threadId);
      }
    };
    navigator.serviceWorker.addEventListener("message", onServiceWorkerMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onServiceWorkerMessage);
  }, []);

  // Returning from a thread remounts the inbox so previews/unread are
  // fresh without waiting on realtime delivery.
  useEffect(() => {
    if (!chatThreadId) setChatInboxKey((k) => k + 1);
  }, [chatThreadId]);

  // The Chat tab's unread badge is an app-level concern: it must show at
  // sign-in (before the tab is ever opened) and update live from any tab.
  // Single source: list_chat_threads, muted threads excluded. The home-screen
  // app icon badge stays in sync with the same total.
  const refreshChatUnread = useCallback(async () => {
    try {
      const rows = await repository.listChatThreads();
      const total = rows.reduce((sum, t) => sum + (t.attention_count ?? (t.notifications_muted ? 0 : t.unread_count)), 0);
      setChatUnreadCount(total);
      syncAppIconBadge(total);
    } catch {
      // best-effort — the inbox load also updates the badge
    }
  }, [repository]);

  const handleChatThreadOpened = useCallback(async () => {
    await refreshChatUnread();
  }, [refreshChatUnread]);

  // Count once identity resolves so the badge is present immediately.
  useEffect(() => {
    if (!identity?.membership) return;
    void refreshChatUnread();
  }, [identity?.membership, refreshChatUnread]);

  // Live badge from any tab: every message bumps chat_threads.last_message_at,
  // so one nav-level subscription covers arrivals across all threads. Delivery
  // is RLS-enforced (a parent only hears threads they can read). Debounced so
  // bursts cost one re-count.
  const chatNavReloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!identity?.membership) return;
    const client = getSupabaseClient();
    const channel = client
      .channel(`chat-threads-nav:${identity.group.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "chat_threads", filter: `group_id=eq.${identity.group.id}` },
        () => {
          if (chatNavReloadTimer.current) clearTimeout(chatNavReloadTimer.current);
          chatNavReloadTimer.current = setTimeout(() => void refreshChatUnread(), 1500);
        },
      )
      .subscribe();
    return () => {
      if (chatNavReloadTimer.current) clearTimeout(chatNavReloadTimer.current);
      client.removeChannel(channel);
    };
  }, [identity?.group.id, identity?.membership, refreshChatUnread]);

  const loadIdentity = useCallback(async () => {
    setIdentityLoading(true);
    setAuthError(null);
    try {
      const [profile, groups] = await Promise.all([
        repository.getCurrentProfile(),
        repository.listAvailableGroups(),
      ]);
      const group = groups[0];
      if (!profile) throw new Error("Your parent profile is still being prepared. Try again.");
      if (!group) throw new Error("The Carpool Crew group has not been configured.");
      const membership = await repository.getCurrentMembership(group.id);
      setIdentity({ profile, group, membership });

      // DB-truth check: does this parent have push subscriptions? Drives the
      // notification banners on the Home screen (re-show after dismissal when
      // push is still missing — parents who dismissed the prompt once and
      // never enabled notifications need to see it again).
      try {
        const { count } = await supabase
          .from("push_subscriptions")
          .select("id", { count: "exact", head: true })
          .eq("profile_id", profile.id);
        setHasPushSubscriptions((count ?? 0) > 0);
      } catch {
        // If the query fails, fall back to the old localStorage-only behavior
        setHasPushSubscriptions(null);
      }
    } catch (error) {
      // Auto-retry on "JWT issued at future" — this is a clock skew issue
      // that resolves when the session refreshes. Sign out locally and
      // let onAuthStateChange pick up the fresh session.
      const msg = error instanceof Error ? error.message : "";
      if (/jwt.*future|issued at.*future/i.test(msg)) {
        try {
          await supabase.auth.refreshSession();
          const [profile, groups] = await Promise.all([
            repository.getCurrentProfile(),
            repository.listAvailableGroups(),
          ]);
          const group = groups[0];
          if (profile && group) {
            const membership = await repository.getCurrentMembership(group.id);
            setIdentity({ profile, group, membership });
            return;
          }
        } catch {
          // Refresh failed — fall through to show the error
        }
      }
      setIdentity(null);
      setAuthError(readableError(error));
    } finally {
      setIdentityLoading(false);
    }
  }, [repository]);

  const loadHousehold = useCallback(async () => {
    if (!identity?.membership) return;
    setHouseholdLoading(true);
    setHouseholdError(null);
    try {
      const [setup, groupKids] = await Promise.all([
        repository.getHouseholdSetup(identity.membership.household_id),
        repository.listGroupChildren(identity.group.id),
      ]);
      setHouseholdSetup(setup);
      setGroupChildren(groupKids);
    } catch (error) {
      setHouseholdError(readableError(error));
    } finally {
      setHouseholdLoading(false);
    }
  }, [identity?.membership, identity?.group?.id, repository]);

  useEffect(() => {
    if (identity?.membership) void loadHousehold();
  }, [identity?.membership, loadHousehold]);

  const loadWeek = useCallback(async () => {
    if (!identity?.group) return;
    setWeekLoading(true);
    setWeekError(null);
    setPlanWeekLoading(true);
    setPlanWeekError(null);
    setPublishedLoading(true);
    try {
      const data = await repository.getCurrentWeek(identity.group.id);
      setWeekData(data);
      const weeks = await repository.listWeeks(identity.group.id);
      setAllWeeks(weeks);
    } catch (error) {
      setWeekError(readableError(error));
    } finally {
      setWeekLoading(false);
    }
    try {
      const planData = await repository.getNextPlanWeek(identity.group.id);
      setPlanWeekData(planData);
    } catch (error) {
      setPlanWeekError(readableError(error));
    } finally {
      setPlanWeekLoading(false);
    }
    try {
      const pubWeek = await repository.getActivePublishedWeek(identity.group.id);
      setPublishedWeek(pubWeek);
    } catch (error) {
      setPublishedWeek(null);
    } finally {
      setPublishedLoading(false);
    }
  }, [identity?.group, repository]);

  const loadPlanViewWeek = useCallback(async () => {
    if (!selectedPlanWeekId) { setPlanViewWeekData(null); return; }
    setPlanViewWeekLoading(true);
    try {
      const data = await repository.getWeekById(selectedPlanWeekId);
      setPlanViewWeekData(data);
    } catch {
      setPlanViewWeekData(null);
    } finally {
      setPlanViewWeekLoading(false);
    }
  }, [selectedPlanWeekId, repository]);

  const activePlanWeek = useMemo(
    () => (selectedPlanWeekId ? planViewWeekData : planWeekData),
    [selectedPlanWeekId, planViewWeekData, planWeekData],
  );

  const loadCheckin = useCallback(async () => {
    if (!identity?.membership || !activePlanWeek) return;
    if (activePlanWeek.trips.length === 0) {
      setCheckin(null);
      setCheckinDetails(null);
      setCheckinError(null);
      setCheckinLoading(false);
      return;
    }
    setCheckinLoading(true);
    setCheckinError(null);
    try {
      const checkinRow = await repository.getOrCreateCheckin(
        activePlanWeek.week.id, identity.membership.household_id, identity.group.id,
      );
      setCheckin(checkinRow);
      let details = await repository.getCheckinDetails(checkinRow.id);
      let needsReload = false;

      if (details.rideRequests.length === 0 && (householdSetup?.children.length ?? 0) > 0) {
        await repository.applyDefaultRideNeeds(
          checkinRow.id, identity.membership.household_id,
          activePlanWeek.trips, householdSetup!.children,
          identity.group.id, identity.profile.id,
        );
        needsReload = true;
      }

      const myDriveAvail = details.driverAvailability.filter(
        (a) => a.driver_profile_id === identity.profile.id,
      );
      if (myDriveAvail.length === 0) {
        const myDefaultVehicle = resolveDriverVehicle(householdSetup?.vehicles ?? [], identity.profile.id);
        await repository.applyDefaultDrivePreferences(
          checkinRow.id, identity.profile.id, activePlanWeek.trips,
          myDefaultVehicle?.id ?? null, identity.group.id,
        );
        needsReload = true;
      }

      if (needsReload) {
        details = await repository.getCheckinDetails(checkinRow.id);
      }

      setCheckinDetails(details);
    } catch (error) {
      setCheckin(null);
      setCheckinDetails(null);
      setCheckinError(readableError(error));
    } finally {
      setCheckinLoading(false);
    }
  }, [identity?.membership, identity?.group, identity?.profile, activePlanWeek, householdSetup, repository]);

  const loadOverview = useCallback(async () => {
    if (!identity?.group || !weekData) return;
    setOverviewLoading(true);
    setOverviewError(null);
    try {
      const data = await repository.getWeekOverview(weekData.week.id, identity.group.id);
      setOverview(data);
    } catch (error) {
      setOverview(null);
      setOverviewError(readableError(error));
    } finally {
      setOverviewLoading(false);
    }
  }, [identity?.group, weekData, repository]);

  useEffect(() => {
    // Installed apps may stay mounted for the entire break. Refresh on a
    // Pacific date change, including when the app resumes from the background.
    const refreshDate = () => setTodayDate(todayInTimezone());
    const dateTimer = window.setInterval(refreshDate, 60_000);
    window.addEventListener("focus", refreshDate);
    document.addEventListener("visibilitychange", refreshDate);
    return () => {
      window.clearInterval(dateTimer);
      window.removeEventListener("focus", refreshDate);
      document.removeEventListener("visibilitychange", refreshDate);
    };
  }, []);

  useEffect(() => {
    if (identity?.membership) void loadWeek();
  }, [identity?.membership, loadWeek, todayDate]);

  useEffect(() => {
    void loadPlanViewWeek();
  }, [loadPlanViewWeek]);

  useEffect(() => {
    if (activePlanWeek) void loadCheckin();
  }, [activePlanWeek, loadCheckin]);

  useEffect(() => {
    if (activeTab === "coordinate" && weekData) void loadOverview();
  }, [activeTab, weekData, loadOverview]);

  const loadSchedule = useCallback(async () => {
    if (!identity?.group || !weekData) return;
    setScheduleLoading(true);
    setScheduleError(null);
    try {
      const roster = await repository.getGroupRoster(identity.group.id);
      const version = await repository.getLatestScheduleVersion(
        weekData.week.id, identity.group.id, weekData.trips,
        roster.children, roster.vehicles, roster.profiles,
      );
      setSchedule(version);
    } catch (error) {
      setSchedule(null);
      setScheduleError(readableError(error));
    } finally {
      setScheduleLoading(false);
    }
  }, [identity?.group, weekData, repository]);

  const [homeScheduleError, setHomeScheduleError] = useState<string | null>(null);

  const loadHomeSchedule = useCallback(async (): Promise<ScheduleVersionWithRosters | null> => {
    if (!identity?.group) return null;
    setHomeScheduleError(null);
    try {
      // Always fetch the week fresh — custom drives can add/remove trips
      // mid-week, and a weekData closure captured before the mutation
      // would never contain them.
      const week = await repository.getCurrentWeek(identity.group.id);
      if (!week) {
        setHomeSchedule(null);
        return null;
      }
      const roster = await repository.getGroupRoster(identity.group.id);
      // Prefer the latest published version for families; fall back to the
      // latest version (draft) only if no published version exists.
      // This prevents a coordinator's draft regeneration from hiding the
      // live published schedule that families are relying on.
      const published = await repository.getLatestPublishedVersion(
        week.week.id, identity.group.id, week.trips,
        roster.children, roster.vehicles, roster.profiles,
      );
      if (published) {
        setHomeSchedule(published);
        return published;
      }
      const version = await repository.getLatestScheduleVersion(
        week.week.id, identity.group.id, week.trips,
        roster.children, roster.vehicles, roster.profiles,
      );
      setHomeSchedule(version);
      return version;
    } catch (error) {
      setHomeSchedule(null);
      setHomeScheduleError(readableError(error));
      return null;
    }
  }, [identity?.group, repository]);

  // Load drive statuses (On my way / Ready) for today's assignments
  const loadDriveStatuses = useCallback(async () => {
    if (!homeSchedule || !identity) return;
    const today = todayInTimezone(identity.group.timezone);
    const todayTrips = homeSchedule.trips.filter(t => t.service_date === today);
    if (todayTrips.length === 0) { setDriveStatuses(new Map()); return; }
    const assignmentIds = new Set<string>();
    for (const trip of todayTrips) {
      const rosters = homeSchedule.rostersByTrip.get(trip.id) ?? [];
      rosters.forEach(r => {
        if (r.driverAssignment.status === "confirmed" || r.driverAssignment.status === "tentative") {
          assignmentIds.add(r.driverAssignment.id);
        }
      });
    }
    if (assignmentIds.size === 0) { setDriveStatuses(new Map()); return; }
    try {
      const next = new Map<string, DriveStatusEntry[]>();
      for (const id of assignmentIds) {
        const statuses = await repository.getDriveStatuses(id);
        next.set(id, statuses);
      }
      setDriveStatuses(next);
    } catch (e) {
      console.error("[carpool] loadDriveStatuses failed:", e);
    }
  }, [homeSchedule, identity, repository]);

  useEffect(() => { void loadDriveStatuses(); }, [loadDriveStatuses]);

  const handleSetDriverOnMyWay = useCallback(async (assignmentId: string) => {
    try {
      await repository.setDriverOnMyWay(assignmentId);
      await loadDriveStatuses();
    } catch (e) {
      console.error("[carpool] setDriverOnMyWay failed:", e);
    }
  }, [repository, loadDriveStatuses]);

  const handleSetRiderReady = useCallback(async (assignmentId: string, childId: string) => {
    try {
      await repository.setRiderReady(assignmentId, childId);
      await loadDriveStatuses();
    } catch (e) {
      console.error("[carpool] setRiderReady failed:", e);
    }
  }, [repository, loadDriveStatuses]);

  const handleClearDriveStatus = useCallback(async (assignmentId: string, childId: string | null) => {
    try {
      await repository.clearDriveStatus(assignmentId, childId);
      await loadDriveStatuses();
    } catch (e) {
      console.error("[carpool] clearDriveStatus failed:", e);
    }
  }, [repository, loadDriveStatuses]);

  const loadPublishedSchedule = useCallback(async () => {
    if (!identity?.group) { setPublishedSchedule(null); return; }
    try {
      // Fetch the published week fresh — custom drives can add/remove trips
      // mid-week, and a publishedWeek closure captured before the mutation
      // would never contain them.
      const pubWeek = await repository.getActivePublishedWeek(identity.group.id);
      setPublishedWeek(prev => samePublishedWeek(prev, pubWeek) ? prev : pubWeek);
      if (!pubWeek) { setPublishedSchedule(null); return; }
      const roster = await repository.getGroupRoster(identity.group.id);
      const version = await repository.getLatestPublishedVersion(
        pubWeek.week.id, identity.group.id, pubWeek.trips,
        roster.children, roster.vehicles, roster.profiles,
      );
      setPublishedSchedule(version);
    } catch (error) {
      setPublishedSchedule(null);
    }
  }, [identity?.group, repository]);

  useEffect(() => {
    if (weekData) void loadHomeSchedule();
  }, [weekData, loadHomeSchedule]);

  useEffect(() => {
    if (publishedWeek) void loadPublishedSchedule();
  }, [publishedWeek, loadPublishedSchedule]);

  useEffect(() => {
    if (!identity?.group) return;
    void (async () => {
      const todayStr = todayInTimezone();
      const futureWeeks = allWeeks.filter((w) => w.starts_on >= todayStr);
      const entries: [string, boolean][] = [];
      for (const w of futureWeeks) {
        const published = await repository.publishedVersionExists(w.id, identity.group!.id);
        entries.push([w.id, published]);
      }
      setPlanWeekLockedMap(Object.fromEntries(entries));
    })();
  }, [allWeeks, identity?.group, repository]);

  const loadAdminAlerts = useCallback(async () => {
    if (!schedule || !identity?.group) return;
    try {
      const alerts = await repository.getDeclinedWithoutVolunteer(
        schedule.version.id,
        identity.group.id,
      );
      setAdminDeclinedAlerts(alerts);
    } catch {
      setAdminDeclinedAlerts([]);
    }
  }, [schedule, identity?.group, repository]);

  const loadAdminRoster = useCallback(async () => {
    if (!identity?.group) return;
    try {
      const roster = await repository.getGroupRoster(identity.group.id);
      setAdminRoster(roster);
    } catch {
      setAdminRoster(null);
    }
  }, [identity?.group, repository]);

  const manuallyAssignDriver = useCallback(async (
    tripId: string,
    versionId: string,
    driverProfileId: string,
    vehicleId: string,
  ) => {
    setManualAssignWorking(true);
    setManualAssignError(null);
    try {
      const newAssignment = await repository.manuallyAssignDriver(
        tripId, versionId, driverProfileId, vehicleId,
      );
      if (newAssignment) {
        void repository.sendPushNotification(newAssignment.id, null, "manually_assigned");
        void repository.sendPushNotification(newAssignment.id, null, "drive_confirmed");
      }
      setAdminAssignTarget(null);
      await loadSchedule();
      await loadHomeSchedule();
      await loadPublishedSchedule();
      await loadAdminAlerts();
    } catch (error) {
      setManualAssignError(readableError(error));
    } finally {
      setManualAssignWorking(false);
    }
  }, [repository, loadSchedule, loadHomeSchedule, loadPublishedSchedule, loadAdminAlerts]);

  const reassignDriver = useCallback(async (
    assignmentId: string,
    driverProfileId: string,
    vehicleId: string,
  ) => {
    setManualAssignWorking(true);
    setManualAssignError(null);
    try {
      const newAssignment = await repository.reassignDriver(
        assignmentId, driverProfileId, vehicleId,
      );
      if (newAssignment) {
        void repository.sendPushNotification(newAssignment.id, null, "manually_assigned");
        void repository.sendPushNotification(newAssignment.id, null, "drive_confirmed");
        void repository.sendDriveReassignedNotification(assignmentId, newAssignment.id);
      }
      await loadSchedule();
      await loadHomeSchedule();
      await loadPublishedSchedule();
      await loadAdminAlerts();
    } catch (error) {
      setManualAssignError(readableError(error));
      throw error;
    } finally {
      setManualAssignWorking(false);
    }
  }, [repository, loadSchedule, loadHomeSchedule, loadPublishedSchedule, loadAdminAlerts]);

  useEffect(() => {
    if (weekData && identity?.membership?.role === "coordinator") void loadSchedule();
  }, [weekData, loadSchedule, identity?.membership?.role]);

  useEffect(() => {
    if (activeTab === "week" && weekData && identity?.membership?.role === "coordinator") void loadSchedule();
  }, [activeTab, weekData, loadSchedule, identity?.membership?.role]);

  useEffect(() => {
    if (activeTab === "coordinate" && weekData && identity?.membership?.role === "coordinator") {
      void loadSchedule();
      void loadAdminRoster();
    }
  }, [activeTab, weekData, loadSchedule, loadAdminRoster, identity?.membership?.role]);

  useEffect(() => {
    if (activeTab === "coordinate" && schedule && identity?.membership?.role === "coordinator") {
      void loadAdminAlerts();
    }
  }, [activeTab, schedule, loadAdminAlerts, identity?.membership?.role]);

  const generateSchedule = useCallback(async () => {
    if (!weekData) return;
    setGenerating(true);
    setGenerateError(null);
    setGenerateWarning(null);
    try {
      const result = await repository.generateDraftSchedule(weekData.week.id);
      if (!result.success) {
        setGenerateError(result.error ?? "Failed to generate schedule.");
      } else {
        await loadSchedule();
        await loadHomeSchedule();
        await loadOverview();
        await loadWeek();
        await loadPublishedSchedule();
        if (result.warning) {
          setGenerateWarning(result.warning);
        }
      }
    } catch (error) {
      setGenerateError(readableError(error));
    } finally {
      setGenerating(false);
    }
  }, [weekData, repository, loadSchedule, loadHomeSchedule, loadOverview, loadWeek, loadPublishedSchedule]);

  const subscribeToPush = useCallback(async () => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    setPushSubscribing(true);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") return;

      const reg = await navigator.serviceWorker.ready;
      const vapidKey = import.meta.env.VITE_VAPID_PUBLIC_KEY;
      if (!vapidKey) return;

      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: vapidKey,
      });

      const json = sub.toJSON();
      if (json.keys?.p256dh && json.keys?.auth) {
        await repository.savePushSubscription(
          sub.endpoint,
          json.keys.p256dh,
          json.keys.auth,
        );
      }
    } catch (err) {
      console.error("[carpool] Push subscription failed:", err);
    } finally {
      setPushSubscribing(false);
    }
  }, [repository]);

  // Auto re-subscribe when permission is granted but no subscription exists.
  // Handles VAPID key rotation: old subscriptions were cleared server-side, but
  // users who previously granted permission won't see the banner again (permission
  // is already "granted"). This silently re-subscribes them with the current key.
  useEffect(() => {
    if (!identity) return;
    if (typeof Notification === "undefined") return;
    if (Notification.permission !== "granted") return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    let cancelled = false;
    (async () => {
      try {
        const reg = await navigator.serviceWorker.ready;
        const existing = await reg.pushManager.getSubscription();
        if (existing) return;
        const vapidKey = import.meta.env.VITE_VAPID_PUBLIC_KEY;
        if (!vapidKey) return;
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: vapidKey,
        });
        if (cancelled) return;
        const json = sub.toJSON();
        if (json.keys?.p256dh && json.keys?.auth) {
          await repository.savePushSubscription(
            sub.endpoint,
            json.keys.p256dh,
            json.keys.auth,
          );
          console.log("[carpool] Auto re-subscribed to push (VAPID key rotation).");
        }
      } catch (err) {
        console.error("[carpool] Auto re-subscribe failed:", err);
      }
    })();
    return () => { cancelled = true; };
  }, [identity, repository]);

  // iOS Safari doesn't support PushManager until the app is installed as a PWA.
  // Show install instructions instead of the standard push permission banner.
  // When the DB says push is missing, the banner re-appears on every visit
  // (localStorage dismissal is ignored — parents who dismissed it once and
  // never enabled notifications need to be reminded).
  const shouldShowIOSInstallBanner = (() => {
    if (!identity) return false;
    if (iosInstallDismissed) return false;
    const pushMissing = hasPushSubscriptions === false;
    if (!pushMissing && localStorage.getItem("ios_install_dismissed") === "true") return false;
    const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
    const isStandalone = window.matchMedia("(display-mode: standalone)").matches;
    const hasPushSupport = "serviceWorker" in navigator && "PushManager" in window;
    return isIOS && !isStandalone && !hasPushSupport;
  })();

  const shouldShowPushBanner = (() => {
    if (!identity) return false;
    if (pushPermissionShown) return false;
    if (typeof Notification === "undefined") return false;
    if (Notification.permission !== "default") return false;
    const pushMissing = hasPushSubscriptions === false;
    if (!pushMissing && localStorage.getItem("push_dismissed") === "true") return false;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return false;
    return true;
  })();

  const shouldShowAvatarNudge = (() => {
    if (!identity) return false;
    if (identity.profile.avatar_url) return false;
    if (localStorage.getItem("avatar_nudge_dismissed") === "true") return false;
    return true;
  })();

  const loadMyAssignments = useCallback(async (scheduleOverride?: ScheduleVersionWithRosters | null) => {
    // Callers that just mutated the schedule pass the fresh version in —
    // the homeSchedule closure captured at render would be stale.
    const schedule = scheduleOverride !== undefined ? scheduleOverride : homeSchedule;
    if (!identity?.group || !schedule) return;
    setAssignmentsLoading(true);
    setAssignmentsError(null);
    try {
const roster = await repository.getGroupRoster(identity.group.id);
      const assignments = await repository.getMyDriverAssignments(
        schedule.version.id,
        identity.profile.id,
        identity.group.id,
        schedule.trips,
        roster.children,
        roster.vehicles,
      );
      setMyAssignments(assignments.filter((a) => a.trip.service_date >= todayDate));

      // Load declined drive alerts and uncovered children for affected parents.
      // These are loaded independently so a failure in alert queries doesn't
      // wipe the assignments that loaded successfully.
      try {
        const [alerts, uncovered] = await Promise.all([
          repository.getAffectedDeclinedDrives(
            schedule.version.id,
            identity.profile.id,
            identity.group.id,
            schedule.version.week_id,
          ),
          repository.getUncoveredChildren(
            schedule.version.id,
            identity.profile.id,
            identity.group.id,
            schedule.version.week_id,
          ),
        ]);
        setDeclinedAlerts(alerts.filter((a) => a.trip.service_date >= todayDate));
        setUncoveredAlerts(uncovered.filter((a) => a.trip.service_date >= todayDate));
      } catch {
        setDeclinedAlerts([]);
        setUncoveredAlerts([]);
      }

      try {
        const incoming = await repository.getPendingIncomingReassignments();
        setPendingIncomingReassignments(incoming);
      } catch {
        setPendingIncomingReassignments([]);
      }
    } catch (error) {
      setMyAssignments([]);
      setDeclinedAlerts([]);
      setUncoveredAlerts([]);
      setAssignmentsError(readableError(error));
    } finally {
      setAssignmentsLoading(false);
    }
  }, [identity?.group, identity?.profile, homeSchedule, repository, todayDate]);

  const updateAssignmentStatus = useCallback((assignmentId: string, status: AssignmentStatus) => {
    setMyAssignments((prev) => prev.map((a) =>
      a.assignment.id === assignmentId
        ? { ...a, assignment: { ...a.assignment, status } }
        : a
    ));
  }, []);

  const cancelDrive = useCallback(async (assignmentId: string) => {
    setConfirmError(null);
    try {
      await repository.respondToDriverAssignment(assignmentId, "declined");
      updateAssignmentStatus(assignmentId, "declined");
      void repository.sendPushNotification(assignmentId, null, "declined");
      void repository.sendPushNotification(assignmentId, null, "drive_cancelled");
      await loadMyAssignments();
      await loadHomeSchedule();
      await loadPublishedSchedule();
    } catch (error) {
      setConfirmError(readableError(error));
      await loadMyAssignments();
    }
  }, [repository, updateAssignmentStatus, loadMyAssignments, loadHomeSchedule, loadPublishedSchedule]);

  const reacceptDrive = useCallback(async (assignmentId: string) => {
    setConfirmError(null);
    setConfirmWorking(true);
    try {
      await repository.respondToDriverAssignment(assignmentId, "confirmed");
      updateAssignmentStatus(assignmentId, "confirmed");
      void repository.sendPushNotification(assignmentId, null, "drive_confirmed");
      void repository.sendPushNotification(assignmentId, null, "volunteered");
      await loadMyAssignments();
      await loadHomeSchedule();
      await loadPublishedSchedule();
    } catch (error) {
      setConfirmError(readableError(error));
      await loadMyAssignments();
    } finally {
      setConfirmWorking(false);
    }
  }, [repository, updateAssignmentStatus, loadMyAssignments, loadHomeSchedule, loadPublishedSchedule]);

  useEffect(() => {
    if (homeSchedule) void loadMyAssignments();
    else {
      setMyAssignments([]);
      setDeclinedAlerts([]);
      setUncoveredAlerts([]);
      setPendingIncomingReassignments([]);
      setAssignmentsLoading(false);
    }
  }, [homeSchedule, loadMyAssignments]);

  const confirmAll = useCallback(async () => {
    const tentative = myAssignments.filter((a) => a.assignment.status === "tentative");
    if (tentative.length === 0) return;
    setConfirmWorking(true);
    setConfirmError(null);
    try {
      for (const entry of tentative) {
        await repository.respondToDriverAssignment(entry.assignment.id, "confirmed");
        void repository.sendPushNotification(entry.assignment.id, null, "drive_confirmed");
      }
      await loadMyAssignments();
    } catch (error) {
      setConfirmError(readableError(error));
      await loadMyAssignments();
    } finally {
      setConfirmWorking(false);
    }
  }, [myAssignments, repository, loadMyAssignments]);

  const volunteerForDrive = useCallback(async (assignmentId: string) => {
    setVolunteerWorking(true);
    setVolunteerError(null);
    try {
      const newAssignment = await repository.volunteerForDrive(assignmentId);
      if (newAssignment) {
        void repository.sendPushNotification(newAssignment.id, null, "volunteered");
        void repository.sendPushNotification(newAssignment.id, null, "drive_confirmed");
      }
      await loadMyAssignments();
      await loadHomeSchedule();
      await loadSchedule();
      await loadPublishedSchedule();
    } catch (error) {
      setVolunteerError(readableError(error));
      void loadMyAssignments();
    } finally {
      setVolunteerWorking(false);
    }
  }, [repository, loadMyAssignments, loadSchedule, loadHomeSchedule, loadPublishedSchedule]);

  const volunteerForUncoveredTrip = useCallback(async (tripId: string, versionId: string) => {
    setVolunteerWorking(true);
    setVolunteerError(null);
    try {
      const newAssignment = await repository.volunteerForUncoveredTrip(tripId, versionId);
      if (newAssignment) {
        void repository.sendPushNotification(newAssignment.id, null, "volunteered");
        void repository.sendPushNotification(newAssignment.id, null, "drive_confirmed");
      }
      await loadMyAssignments();
      await loadHomeSchedule();
      await loadSchedule();
      await loadPublishedSchedule();
    } catch (error) {
      setVolunteerError(readableError(error));
      void loadMyAssignments();
    } finally {
      setVolunteerWorking(false);
    }
  }, [repository, loadMyAssignments, loadSchedule, loadHomeSchedule, loadPublishedSchedule]);

  const loadReassignRoster = useCallback(async () => {
    if (!identity?.group) return;
    const roster = await repository.getGroupRoster(identity.group.id);
    setReassignRoster(roster);
  }, [identity?.group, repository]);

  const loadPendingOutgoing = useCallback(async (assignmentId: string) => {
    try {
      const req = await repository.getPendingOutgoingReassignment(assignmentId);
      setPendingOutgoingReassignment(req);
    } catch {
      setPendingOutgoingReassignment(null);
    }
  }, [repository]);

  const handleOpenReassign = useCallback(async (assignmentId: string) => {
    setReassignError(null);
    await Promise.all([loadReassignRoster(), loadPendingOutgoing(assignmentId)]);
    setReassignDriveId(assignmentId);
  }, [loadReassignRoster, loadPendingOutgoing]);

  const handleRequestReassignment = useCallback(async (assignmentId: string, targetProfileId: string) => {
    setReassignWorking(true);
    setReassignError(null);
    try {
      const req = await repository.requestDriveReassignment(assignmentId, targetProfileId);
      void repository.sendReassignmentNotification(req.id, "reassignment_requested");
      setPendingOutgoingReassignment(req);
      await loadPendingOutgoing(assignmentId);
    } catch (error) {
      setReassignError(readableError(error));
    } finally {
      setReassignWorking(false);
    }
  }, [repository, loadPendingOutgoing]);

  const handleAcceptReassignment = useCallback(async (requestId: string) => {
    setReassignWorking(true);
    setReassignError(null);
    try {
      await repository.respondToReassignmentRequest(requestId, "accepted");
      void repository.sendReassignmentNotification(requestId, "reassignment_accepted");
      await loadMyAssignments();
      await loadHomeSchedule();
      await loadSchedule();
      await loadPublishedSchedule();
    } catch (error) {
      setReassignError(readableError(error));
    } finally {
      setReassignWorking(false);
    }
  }, [repository, loadMyAssignments, loadSchedule, loadHomeSchedule, loadPublishedSchedule]);

  const handleDeclineReassignment = useCallback(async (requestId: string) => {
    setReassignWorking(true);
    setReassignError(null);
    try {
      await repository.respondToReassignmentRequest(requestId, "declined");
      void repository.sendReassignmentNotification(requestId, "reassignment_declined");
      await loadMyAssignments();
    } catch (error) {
      setReassignError(readableError(error));
    } finally {
      setReassignWorking(false);
    }
  }, [repository, loadMyAssignments]);

  const handleCancelReassignment = useCallback(async (requestId: string) => {
    setReassignWorking(true);
    setReassignError(null);
    try {
      await repository.cancelReassignmentRequest(requestId);
      setPendingOutgoingReassignment(null);
    } catch (error) {
      setReassignError(readableError(error));
    } finally {
      setReassignWorking(false);
    }
  }, [repository]);

  const profileByIdMap = useMemo(() => {
    const m = new Map<string, { full_name: string; avatar_url: string | null }>();
    if (reassignRoster) {
      for (const p of reassignRoster.profiles) m.set(p.id, { full_name: p.full_name, avatar_url: p.avatar_url });
    }
    const schedule = publishedSchedule ?? homeSchedule;
    if (schedule) {
      for (const entries of schedule.rostersByTrip.values()) {
        for (const entry of entries) {
          if (!m.has(entry.driverProfile.id)) m.set(entry.driverProfile.id, { full_name: entry.driverProfile.full_name, avatar_url: entry.driverProfile.avatar_url });
        }
      }
    }
    return m;
  }, [reassignRoster, publishedSchedule, homeSchedule]);

  const publishSchedule = useCallback(async () => {
    if (!schedule || !identity?.group) return;
    setPublishing(true);
    try {
      await repository.publishSchedule(schedule.version.id, identity.group.id);
      await repository.sendPushNotification(null, schedule.version.id, "published");
      await loadSchedule();
      await loadHomeSchedule();
      await loadWeek();
      await loadPublishedSchedule();
    } catch (error) {
      setGenerateError(readableError(error));
    } finally {
      setPublishing(false);
    }
  }, [schedule, identity, repository, loadSchedule, loadHomeSchedule, loadWeek, loadPublishedSchedule]);

  const createWeek = useCallback(async () => {
    if (!identity?.group) return;
    setCreatingWeek(true);
    setCreateWeekError(null);
    try {
      await repository.createWeekWithTrips(
        identity.group.id, nextMonday(),
        identity.group.meeting_point, identity.group.school_name,
      );
      await loadWeek();
    } catch (error) {
      setCreateWeekError(readableError(error));
    } finally {
      setCreatingWeek(false);
    }
  }, [identity?.group, repository, loadWeek]);

  useEffect(() => {
    let mounted = true;

    void supabase.auth.getSession().then(async ({ data, error }) => {
      if (!mounted) return;
      if (error) {
        console.warn("[auth] getSession error:", error.message);
        await supabase.auth.signOut({ scope: "local" });
      }
      setAuthInitialized(true);

      // Dev/staging test auth bypass: auto sign in with ?testAuth=email|password
      // Checked BEFORE the session check so switching demo accounts works even
      // when a session already exists (signs out the old user first).
      if (import.meta.env.DEV || isStaging) {
        const params = new URLSearchParams(window.location.search);
        const testAuth = params.get("testAuth");
        if (testAuth) {
          const [email, password] = testAuth.split("|");
          if (email && password) {
            // If existing session is for a different user, sign out first
            if (data.session && data.session.user?.email !== email) {
              await supabase.auth.signOut({ scope: "local" });
            }
            const { error: signInError } = await supabase.auth.signInWithPassword({ email, password });
            if (signInError) setAuthError(readableError(signInError));
            // Clean the URL so testAuth doesn't persist across reloads/navigation
            window.history.replaceState({}, document.title, window.location.pathname);
            // onAuthStateChange will handle setting session + loadIdentity
            return;
          }
        }
      }

      // Normal flow: no testAuth param
      setSession(data.session);
      if (data.session) {
        void loadIdentity();
      }
    });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (!mounted) return;
      setSession(nextSession);
      setAuthInitialized(true);
      if (nextSession) {
        window.setTimeout(() => {
          if (mounted) void loadIdentity();
        }, 0);
      } else {
        setIdentity(null);
      }
    });

    if (window.location.search.includes("error=") || window.location.hash.includes("error=")) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }

    return () => {
      mounted = false;
      listener.subscription.unsubscribe();
    };
  }, [loadIdentity, supabase]);

  const signIn = async () => {
    setAuthWorking(true);
    setAuthError(null);
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: window.location.origin },
      });
      if (error) throw error;
    } catch (error) {
      setAuthError(readableError(error));
      setAuthWorking(false);
    }
  };

  const signOut = async () => {
    setAuthWorking(true);
    setAuthError(null);
    // Strip testAuth from URL so reload doesn't re-sign-in
    if (window.location.search.includes("testAuth=")) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
    try {
      const { error } = await supabase.auth.signOut({ scope: "local" });
      if (error) console.error("[signOut]", error);
    } catch (err) {
      console.error("[signOut]", err);
    }
    // Clear all state after signOut completes (not optimistically)
    setSession(null);
    setIdentity(null);
    setAccountOpen(false);
    setReviewOpen(false);
    setDirectoryOpen(false);
    setDirectoryParentId(null);
    setDriveDetailId(null);
    setFaqOpen(false);
    setChatThreadId(null);
    setChatUnreadCount(0);
    syncAppIconBadge(0);
    setActiveTab("home");
    setAuthWorking(false);
  };

const navItems = useMemo(() => {
    const items: { id: AppTab; label: string; icon: typeof HomeIcon }[] = [
      { id: "home" as const, label: "Home", icon: HomeIcon },
      { id: "week" as const, label: "This Week", icon: CalendarIcon },
      { id: "plan" as const, label: "Next Week", icon: BackpackIcon },
      { id: "chat" as const, label: "Chat", icon: ChatBubbleIcon },
    ];
    if (identity?.membership?.role === "coordinator") {
      items.push({ id: "coordinate" as const, label: "Admin", icon: GroupIcon });
    }
    return items;
  }, [identity?.membership?.role]);

  const navigate = (tab: AppTab) => {
    setTodayDate(todayInTimezone());
    setReviewOpen(false);
    setAccountOpen(false);
    setDirectoryOpen(false);
    setDriveDetailId(null);
    setFaqOpen(false);
    setChatThreadId(null);
    setActiveTab(tab);
  };

  // Open (or create) the DM with another parent. Entry points
  // (ParentDetailScreen, DriveDetailScreen) wrap this in their own
  // working/error states.
  const openDmWithParent = useCallback(
    (profileId: string) =>
      repository.createDmThread(profileId).then((threadId) => {
        setDirectoryOpen(false);
        setDirectoryParentId(null);
        setDriveDetailId(null);
        setActiveTab("chat");
        setChatThreadId(threadId);
      }),
    [repository],
  );

  // ── Drive parent threads ────────────────────────────────────────
  // "Message parents" on a drive opens (find-or-create) the shared thread
  // with the driver + the parents of every child riding that car — the
  // ensure_drive_thread RPC is idempotent per roster parent set, so every
  // tap from any connected parent lands in the same conversation.
  const [driveMsgWorking, setDriveMsgWorking] = useState(false);
  const [driveMsgError, setDriveMsgError] = useState<string | null>(null);
  const openDriveThread = useCallback(
    async (tripId: string, scheduleVersionId: string) => {
      if (driveMsgWorking) return;
      setDriveMsgWorking(true);
      setDriveMsgError(null);
      try {
        const threadId = await repository.ensureDriveThread(tripId, scheduleVersionId);
        setDriveDetailId(null);
        setActiveTab("chat");
        setChatThreadId(threadId);
      } catch (e) {
        setDriveMsgError(readableError(e));
      } finally {
        setDriveMsgWorking(false);
      }
    },
    [repository, driveMsgWorking],
  );

  // ── Ad hoc custom drives ────────────────────────────────────────
  // Remaining offerable days of the published week: today (or the week
  // start if it's in the future) through Friday, skipping no-school days.
  const offerableDates = useMemo(() => {
    if (!weekData) return [];
    const startsOn = weekData.week.starts_on;
    const dates: string[] = [];
    const start = new Date((todayDate > startsOn ? todayDate : startsOn) + "T00:00:00");
    for (let offset = 0; offset < 5; offset++) {
      const d = new Date(start);
      d.setDate(start.getDate() + offset);
      const serviceDate = dateInTimezone(d);
      if (isNoSchoolDay(serviceDate)) continue;
      dates.push(serviceDate);
    }
    return dates;
  }, [weekData, todayDate]);

  const canOfferCustomDrive = useMemo(() => {
    // Extra drives extend the PUBLISHED roster (decision 2026-09-27,
    // reversing the Sep 13 any-juncture relaxation): the RPC rejects
    // offers until the week's schedule is published, and the Home button
    // renders visible-but-disabled pre-publish with an explainer
    // (schedulePublished prop). This memo covers only eligibility —
    // identity, remaining school days, and a household vehicle.
    if (!identity || offerableDates.length === 0) return false;
    const householdId = identity.membership?.household_id;
    if (!householdId || !householdSetup) return false;
    return resolveDriverVehicle(householdSetup.vehicles, identity.profile.id) !== null;
  }, [identity, householdSetup, offerableDates]);

  // Pre-compute other same-day same-direction rides for the given children
  // (from the current rosters) — used to prompt "cancel the other ride"
  // after a child joins or is added to a custom drive.
  const findCustomOverlaps = useCallback(
    (customTripId: string, serviceDate: string, direction: string, childIds: string[]) => {
      const sched = homeSchedule ?? publishedSchedule;
      if (!sched) return [] as Array<{ childId: string; childName: string; otherLabel: string; otherAssignmentId: string }>;
      const out: Array<{ childId: string; childName: string; otherLabel: string; otherAssignmentId: string }> = [];
      for (const childId of childIds) {
        const child = groupChildren.find((c) => c.id === childId);
        if (!child) continue;
        for (const trip of sched.trips) {
          if (trip.id === customTripId || trip.service_date !== serviceDate || trip.direction !== direction) continue;
          const rosters = sched.rostersByTrip.get(trip.id) ?? [];
          for (const roster of rosters) {
            if (
              roster.children.some((c) => c.id === childId)
              && (roster.driverAssignment.status === "tentative" || roster.driverAssignment.status === "confirmed")
            ) {
              out.push({
                childId,
                childName: `${child.first_name} ${child.last_name}`,
                otherLabel: tripLabel(trip),
                otherAssignmentId: roster.driverAssignment.id,
              });
              break;
            }
          }
        }
      }
      return out;
    },
    [homeSchedule, publishedSchedule, groupChildren],
  );

  const offerCustomDrive = useCallback(
    async (date: string, direction: "morning" | "afternoon", time: string, childIds: string[]) => {
      if (!identity) return;
      setOfferWorking(true);
      setOfferError(null);
      try {
        const assignment = await repository.offerCustomDrive(identity.group.id, date, direction, time, childIds);
        void repository.sendPushNotification(assignment.id, null, "drive_confirmed");
        void repository.sendCustomDriveNotification("custom_drive_offered", assignment.trip_id);
        const conflicts = findCustomOverlaps(assignment.trip_id, date, direction, childIds);
        const fresh = await loadHomeSchedule();
        await loadMyAssignments(fresh);
        await loadPublishedSchedule();
        setOfferSheetOpen(false);
        if (conflicts.length > 0) setOverlapPrompt(conflicts[0]);
      } catch (e) {
        setOfferError(readableError(e));
      } finally {
        setOfferWorking(false);
      }
    },
    [identity, repository, findCustomOverlaps, loadHomeSchedule, loadMyAssignments, loadPublishedSchedule],
  );

  const cancelCustomDrive = useCallback(
    async (tripId: string) => {
      try {
        const info = await repository.cancelCustomDrive(tripId);
        void repository.sendCustomDriveNotification("custom_drive_cancelled", null, undefined, info);
      } catch (e) {
        console.error("[carpool] cancel custom drive failed:", e);
      }
      setDriveDetailId(null);
      const fresh = await loadHomeSchedule();
      await loadMyAssignments(fresh);
      await loadPublishedSchedule();
    },
    [repository, loadHomeSchedule, loadMyAssignments, loadPublishedSchedule],
  );

  const joinCustomDrive = useCallback(
    async (trip: Tables<"trips">, childId: string) => {
      const conflicts = findCustomOverlaps(trip.id, trip.service_date, trip.direction, [childId]);
      await repository.joinCustomDrive(trip.id, [childId]);
      void repository.sendCustomDriveNotification("custom_drive_joined", trip.id, [childId]);
      await loadHomeSchedule();
      await loadPublishedSchedule();
      if (conflicts.length > 0) setOverlapPrompt(conflicts[0]);
    },
    [findCustomOverlaps, repository, loadHomeSchedule, loadPublishedSchedule],
  );

  const renderContent = () => {
    if (!identity) return null;
    if (accountOpen && identity) {
      return (
        <AccountScreen
          profile={identity.profile}
          setup={householdSetup}
          setupLoading={householdLoading}
          setupError={householdError}
          groupChildren={groupChildren}
          repository={repository}
          householdId={identity.membership?.household_id ?? ""}
          groupId={identity.group.id}
          onReloadHousehold={() => { void loadHousehold(); void loadIdentity(); }}
          onBack={() => setAccountOpen(false)}
          onSignOut={() => void signOut()}
          working={authWorking}
        />
      );
    }

    if (reviewOpen) {
      return (
        <ReviewScreen
          myAssignments={myAssignments}
          repository={repository}
          onResponded={async () => { await loadMyAssignments(); }}
          onBack={() => setReviewOpen(false)}
          onDeclined={(assignmentId) => void repository.sendPushNotification(assignmentId, null, "declined")}
          onAssignmentStatusChange={updateAssignmentStatus}
          timezone={identity.group.timezone}
        />
      );
    }

    if (directoryOpen && identity) {
      if (directoryParentId) {
        return (
          <ParentDetailWrapper
            parentId={directoryParentId}
            groupId={identity.group.id}
            groupChildren={groupChildren}
            repository={repository}
            onBack={() => setDirectoryParentId(null)}
            onMessage={openDmWithParent}
          />
        );
      }
      return (
        <DirectoryScreen
          groupId={identity.group.id}
          repository={repository}
          onBack={() => setDirectoryOpen(false)}
          onOpenParent={(id) => setDirectoryParentId(id)}
        />
      );
    }

    if (reassignDriveId && identity) {
      const found = (homeSchedule ? findDriveDetail(homeSchedule, reassignDriveId) : null)
        ?? (publishedSchedule ? findDriveDetail(publishedSchedule, reassignDriveId) : null);
      if (found) {
        return (
          <ReassignmentPickerScreen
            assignmentId={reassignDriveId}
            entry={found.entry}
            trip={found.trip}
            serviceDate={found.serviceDate}
            roster={reassignRoster}
            currentProfileId={identity.profile.id}
            currentHouseholdId={identity.membership?.household_id ?? null}
            onBack={() => { setReassignDriveId(null); setReassignError(null); }}
            onRequest={(aid, tpid) => void handleRequestReassignment(aid, tpid)}
            onCancelReassignment={(rid) => void handleCancelReassignment(rid)}
            pendingOutgoingRequest={pendingOutgoingReassignment}
            profileById={profileByIdMap}
            working={reassignWorking}
            error={reassignError}
          />
        );
      }
    }

    if (driveDetailId && identity) {
      const found = (homeSchedule ? findDriveDetail(homeSchedule, driveDetailId) : null)
        ?? (publishedSchedule ? findDriveDetail(publishedSchedule, driveDetailId) : null);
      if (found) {
          const isCoordinator = identity.membership?.role === "coordinator";
          const householdId = identity.membership?.household_id ?? null;
          const isCustomDrive = found.trip.slot === "custom";
          const customJoinChildren = isCustomDrive && householdId
            ? groupChildren.filter((c) => c.household_id === householdId
                && !found.entry.children.some((rc) => rc.id === c.id))
            : [];
          const customSeatsRemaining = Math.max(
            0,
            found.entry.driverAssignment.child_passenger_capacity - found.entry.children.length,
          );

          // Compute sibling afternoon trip info for the switch button — only for
          // the standard slots; ad hoc custom drives have no sibling trip.
          const searchSchedule2 = homeSchedule ?? publishedSchedule;
          let siblingTripLabel: string | undefined;
          let siblingTripAvailable = false;
          if (found.trip.direction === "afternoon" && searchSchedule2
              && (found.trip.slot === "pm_early" || found.trip.slot === "pm_late")) {
            const siblingSlot = found.trip.slot === "pm_early" ? "pm_late" : "pm_early";
            for (const t of searchSchedule2.trips) {
              if (t.service_date === found.trip.service_date && t.slot === siblingSlot && t.direction === "afternoon") {
                siblingTripLabel = formatMeetingTime(t.meeting_time);
                // Check if any driver assignment on the sibling trip has capacity
                const siblingRosters = searchSchedule2.rostersByTrip.get(t.id) ?? [];
                for (const roster of siblingRosters) {
                  if (roster.driverAssignment.status === "tentative" || roster.driverAssignment.status === "confirmed") {
                    const capacity = roster.driverAssignment.child_passenger_capacity;
                    const riderCount = roster.children.length;
                    if (riderCount < capacity) {
                      siblingTripAvailable = true;
                      break;
                    }
                  }
                }
                break;
              }
            }
          }

          return (
            <DriveDetailScreen
              entry={found.entry}
              trip={found.trip}
              serviceDate={found.serviceDate}
              onBack={() => setDriveDetailId(null)}
              householdId={householdId}
              isCoordinator={isCoordinator}
              onRemoveChild={async (childId, driverAssignmentId, childName) => {
                try {
                  if (isCoordinator) {
                    await repository.cancelRideForChildByCoordinator(childId, driverAssignmentId);
                    void repository.sendPushNotification(driverAssignmentId, null, "rider_cancelled_by_coordinator", childId);
                  } else {
                    await repository.cancelRideForChild(childId, driverAssignmentId);
                    void repository.sendPushNotification(driverAssignmentId, null, "rider_cancelled", childId);
                  }
                  await loadHomeSchedule();
                } catch (e) {
                  console.error("[carpool] remove child from drive failed:", e);
                  throw e;
                }
              }}
              driveStatuses={driveStatuses.get(found.entry.driverAssignment.id) ?? []}
              timezone={identity.group.timezone}
              currentProfileId={identity.profile.id}
              onSetDriverOnMyWay={() => void handleSetDriverOnMyWay(found.entry.driverAssignment.id)}
              onSetRiderReady={(childId) => void handleSetRiderReady(found.entry.driverAssignment.id, childId)}
              onReassignDrive={(aid) => void handleOpenReassign(aid)}
              pendingOutgoingRequest={pendingOutgoingReassignment}
              onCancelReassignment={(rid) => void handleCancelReassignment(rid)}
              profileById={profileByIdMap}
              adminRoster={adminRoster}
              onAdminReassign={async (assignmentId, driverProfileId, vehicleId) => {
                await reassignDriver(assignmentId, driverProfileId, vehicleId);
                void repository.sendPushNotification(null, found.entry.driverAssignment.schedule_version_id, "published");
                await loadHomeSchedule();
                await loadPublishedSchedule();
                setDriveDetailId(null);
              }}
              onSwitchAfternoonTrip={async (childId, driverAssignmentId) => {
                const result = await repository.switchChildAfternoonTrip(childId, driverAssignmentId);
                void repository.sendRiderSwitchedNotification(
                  result.old_driver_assignment_id,
                  result.new_driver_assignment_id,
                  childId,
                );
                await loadHomeSchedule();
                await loadPublishedSchedule();
              }}
              siblingTripLabel={siblingTripLabel}
              siblingTripAvailable={siblingTripAvailable}
              onMessageDriver={openDmWithParent}
              onMessageParents={found.entry.children.length > 0 ? () => void openDriveThread(found.trip.id, found.entry.driverAssignment.schedule_version_id) : undefined}
              messageParentsWorking={driveMsgWorking}
              messageParentsError={driveMsgError}
              customJoinChildren={isCustomDrive ? customJoinChildren : undefined}
              customSeatsRemaining={customSeatsRemaining}
              onJoinCustomDrive={isCustomDrive ? (childId) => joinCustomDrive(found.trip, childId) : undefined}
              onCancelCustomDrive={isCustomDrive ? () => cancelCustomDrive(found.trip.id) : undefined}
            />
          );
        }
    }

    if (faqOpen && identity) {
      return <FaqScreen onBack={() => setFaqOpen(false)} />;
    }

    if (activeTab === "plan") {
      const planWeek = activePlanWeek;
      const planWeekStarted = planWeek
        ? planWeek.week.starts_on <= todayInTimezone()
        : false;
      const planWeekPublished = planWeek
        ? planWeekLockedMap[planWeek.week.id] ?? false
        : false;
      return (
        <PlanScreen
          week={planWeek}
          weekLoading={selectedPlanWeekId ? planViewWeekLoading : planWeekLoading}
          weekError={selectedPlanWeekId ? null : planWeekError}
          checkin={checkin}
          checkinDetails={checkinDetails}
          checkinLoading={checkinLoading}
          checkinError={checkinError}
          setup={householdSetup}
          repository={repository}
          driverProfileId={identity.profile.id}
          groupId={identity.group.id}
          onReloadCheckin={loadCheckin}
          onReloadWeek={() => void loadWeek()}
          isCoordinator={identity.membership?.role === "coordinator"}
          onCreateWeek={() => void createWeek()}
          avatarUrl={identity.profile.avatar_url}
          onAccount={() => setAccountOpen(true)}
          allWeeks={allWeeks}
          selectedWeekId={selectedPlanWeekId}
          onSelectWeek={setSelectedPlanWeekId}
          weekPublished={planWeekPublished}
          weekStarted={planWeekStarted}
        />
      );
    }

    if (activeTab === "week") {
      // On weekends (Saturday/Sunday), show the upcoming week's draft/tentative
      // schedule instead of the previous week's published roster. On Saturday
      // the WeekScreen shows a "check in for next week" note; on Sunday it
      // shows the draft schedule with tentative/confirmed drivers.
      const isWeekend = new Date(todayDate + "T00:00:00").getDay() === 6 || new Date(todayDate + "T00:00:00").getDay() === 0;
      const weekHasNoTrips = weekData !== null && weekData.trips.length === 0;
      const weekScreenWeek = isWeekend || weekHasNoTrips ? weekData : publishedWeek;
      const weekScreenSchedule = weekHasNoTrips ? null : isWeekend ? homeSchedule : publishedSchedule;
      const weekScreenLoading = isWeekend || weekHasNoTrips ? weekLoading : publishedLoading;
      return (
        <WeekScreen
          week={weekScreenWeek}
          weekLoading={weekScreenLoading}
          weekError={null}
          schedule={weekScreenSchedule}
          scheduleLoading={weekScreenLoading}
          scheduleError={null}
          isCoordinator={identity.membership?.role === "coordinator"}
          onReloadWeek={() => void loadWeek()}
          onReloadSchedule={() => void loadPublishedSchedule()}
          weekStartsOn={weekScreenWeek?.week.starts_on ?? null}
          avatarUrl={identity.profile.avatar_url}
          onAccount={() => setAccountOpen(true)}
onOpenDrive={(id) => { void loadDriveStatuses(); void loadPendingOutgoing(id); void loadAdminRoster(); setDriveDetailId(id); }}
          onCheckIn={() => navigate("plan")}
          todayDate={todayDate}
        />
      );
    }

    if (activeTab === "chat") {
      return (
        <ChatInboxScreen
          key={chatInboxKey}
          repository={repository}
          groupId={identity.group.id}
          myProfileId={identity.profile.id}
          avatarUrl={identity.profile.avatar_url}
          onAccount={() => setAccountOpen(true)}
          onOpenThread={(threadId) => setChatThreadId(threadId)}
          onUnreadCount={setChatUnreadCount}
        />
      );
    }

    if (activeTab === "coordinate" && identity?.membership?.role === "coordinator") {
      return (
        <CoordinatorScreen
          week={weekData}
          weekLoading={weekLoading}
          weekError={weekError}
          overview={overview}
          overviewLoading={overviewLoading}
          overviewError={overviewError}
          isCoordinator={identity.membership?.role === "coordinator"}
          onCreateWeek={() => void createWeek()}
          creatingWeek={creatingWeek}
          createWeekError={createWeekError}
          onGenerate={() => void generateSchedule()}
          generating={generating}
          generateError={generateError}
          schedule={schedule}
          scheduleStatus={schedule?.version.status === "published" ? "published" : schedule?.version.status === "draft" ? "draft" : null}
          scheduleGeneratedAt={schedule?.version.generated_at ?? null}
          schedulePublishedAt={schedule?.version.published_at ?? null}
          onPublish={() => void publishSchedule()}
          publishing={publishing}
          onReloadWeek={() => void loadWeek()}
          onReloadOverview={() => void loadOverview()}
          declinedCount={schedule ? countDeclinedRosters(schedule) : 0}
          uncoveredCount={schedule ? countUncoveredTrips(schedule) : 0}
          tentativeCount={schedule ? countTentativeAssignments(schedule) : 0}
          uncoveredRidersByTrip={schedule?.uncoveredRidersByTrip ?? new Map()}
          generateWarning={generateWarning}
          avatarUrl={identity.profile.avatar_url}
          onAccount={() => setAccountOpen(true)}
          onAssignDriver={(tripId, versionId) => { void loadAdminRoster(); setAdminAssignTarget({ tripId, versionId }); }}
          adminAssignTarget={adminAssignTarget}
          adminRoster={adminRoster}
          adminDeclinedAlerts={adminDeclinedAlerts}
          onManuallyAssign={manuallyAssignDriver}
          manualAssignWorking={manualAssignWorking}
          manualAssignError={manualAssignError}
          onCloseAssignSheet={() => setAdminAssignTarget(null)}
          onContactHousehold={() => setDirectoryOpen(true)}
        />
      );
    }

    const householdId = identity.membership?.household_id;
    // A child is "in schedule" only when at least one of their roster
    // entries is on a tentative or confirmed driver. Declined/expired/
    // released assignments are not actually covering the child —
    // the hero must not claim "rides are scheduled" in those states.
    const familyChildInSchedule = homeSchedule && householdId
      ? Array.from(homeSchedule.rostersByTrip.values())
          .flat()
          .some(entry =>
            entry.children.some(child => child.household_id === householdId)
            && (entry.driverAssignment.status === "tentative"
              || entry.driverAssignment.status === "confirmed")
          )
      : false;

    return (
      <HomeScreen
        myAssignments={myAssignments}
        assignmentsLoading={assignmentsLoading}
        assignmentsError={assignmentsError}
        confirmError={confirmError}
        schedulePublished={homeSchedule?.version.status === "published"}
        hasHomeSchedule={homeSchedule !== null}
        homeSchedule={homeSchedule}
        homeScheduleVersionId={homeSchedule?.version.id ?? null}
        homeScheduleError={homeScheduleError}
        familyChildInSchedule={familyChildInSchedule}
        onConfirmAll={() => void confirmAll()}
        onReview={() => setReviewOpen(true)}
        onCoverage={() => navigate("week")}
        onCheckIn={() => navigate("plan")}
        onDirectory={() => setDirectoryOpen(true)}
        onAccount={() => setAccountOpen(true)}
        onFaq={() => setFaqOpen(true)}
        onRetryAssignments={() => void loadMyAssignments()}
        onVolunteer={(assignmentId) => void volunteerForDrive(assignmentId)}
        onVolunteerUncovered={(tripId, versionId) => void volunteerForUncoveredTrip(tripId, versionId)}
        onCancelDrive={(assignmentId) => void cancelDrive(assignmentId)}
        onReaccept={(assignmentId) => void reacceptDrive(assignmentId)}
        working={confirmWorking}
        volunteerWorking={volunteerWorking}
        volunteerError={volunteerError}
        avatarUrl={identity.profile.avatar_url}
        weekStartsOn={weekData?.week.starts_on ?? null}
        weekHasNoTrips={weekData !== null && weekData.trips.length === 0}
        confirmationDeadline={weekData?.week.confirmation_deadline ?? null}
        checkinDeadline={weekData?.week.checkin_deadline ?? null}
        declinedAlerts={declinedAlerts}
        uncoveredAlerts={uncoveredAlerts}
        pendingIncomingReassignments={pendingIncomingReassignments}
        onAcceptReassignment={(requestId) => void handleAcceptReassignment(requestId)}
        onDeclineReassignment={(requestId) => void handleDeclineReassignment(requestId)}
        reassignmentWorking={reassignWorking}
        reassignmentProfileById={profileByIdMap}
        reassignmentSchedule={publishedSchedule ?? homeSchedule}
        showPushBanner={shouldShowPushBanner}
        onAllowPush={() => { setPushPermissionShown(true); void subscribeToPush(); }}
        onDismissPush={() => { setPushPermissionShown(true); localStorage.setItem("push_dismissed", "true"); }}
        pushSubscribing={pushSubscribing}
        showIOSInstallBanner={shouldShowIOSInstallBanner}
        onDismissIOSInstall={() => { setIOSInstallDismissed(true); localStorage.setItem("ios_install_dismissed", "true"); }}
        timezone={identity.group.timezone}
        todayDate={todayDate}
        onOpenDrive={(id) => { void loadDriveStatuses(); void loadPendingOutgoing(id); void loadAdminRoster(); setDriveDetailId(id); }}
        showAvatarNudge={shouldShowAvatarNudge}
        householdId={householdId ?? null}
        householdChildren={householdId ? groupChildren.filter(c => c.household_id === householdId) : []}
        onCancelRide={async (childId, driverAssignmentId, childName) => {
          await repository.cancelRideForChild(childId, driverAssignmentId);
          void repository.sendPushNotification(driverAssignmentId, null, "rider_cancelled", childId);
          await loadHomeSchedule();
        }}
        onAddRideBack={async (childId, driverAssignmentId, tripId, versionId, groupId) => {
          await repository.addRideBackForChild(childId, driverAssignmentId, tripId, versionId, groupId);
          await loadHomeSchedule();
        }}
        driveStatuses={driveStatuses}
        onSetDriverOnMyWay={(assignmentId) => void handleSetDriverOnMyWay(assignmentId)}
        onSetRiderReady={(assignmentId, childId) => void handleSetRiderReady(assignmentId, childId)}
        onClearDriveStatus={(assignmentId, childId) => void handleClearDriveStatus(assignmentId, childId)}
        canOfferCustomDrive={canOfferCustomDrive}
        onDriveMessageParents={(tripId, versionId) => void openDriveThread(tripId, versionId)}
        driveMsgWorking={driveMsgWorking}
        driveMsgError={driveMsgError}
        onOfferCustomDrive={() => setOfferSheetOpen(true)}
      />
    );
  };

  if (!authInitialized || (session && identityLoading && !identity)) {
    return (
      <div className="prototype-shell">
        <MobileScroll className="app-screen">
          <main className="app-main" aria-label="Carpool Crew app">
            <AuthLoadingScreen />
          </main>
        </MobileScroll>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="prototype-shell">
        <MobileScroll className="app-screen">
          <main className="app-main" aria-label="Carpool Crew sign in">
            <SignInScreen error={authError} working={authWorking} onSignIn={() => void signIn()} />
          </main>
        </MobileScroll>
      </div>
    );
  }

if (authError && !identity) {
    return (
      <div className="prototype-shell">
        <MobileScroll className="app-screen">
          <main className="app-main" aria-label="Carpool Crew connection error">
            <div className="auth-screen auth-recovery-screen">
              <span className="auth-mark"><ExclamationTriangleIcon width="24" height="24" /></span>
              <h1>We couldn't finish signing you in.</h1>
              <div className="auth-error" role="alert">{authError}</div>
              <button className="primary-button" onClick={async () => {
                try { await supabase.auth.refreshSession(); } catch { /* ignore */ }
                void loadIdentity();
              }}>Refresh session</button>
              <button className="text-button" onClick={() => void loadIdentity()}>Try again</button>
              <button className="text-button" onClick={() => void signOut()}>Sign out</button>
            </div>
          </main>
        </MobileScroll>
      </div>
    );
  }

  if (identity && !identity.membership) {
    return (
      <div className="prototype-shell">
        <MobileScroll className="app-screen">
          <main className="app-main" aria-label="Carpool Crew onboarding">
            <OnboardingScreen
              identity={identity}
              repository={repository}
              onComplete={loadIdentity}
              onSignOut={() => void signOut()}
            />
          </main>
        </MobileScroll>
      </div>
    );
  }

  if (!identity) {
    return (
      <div className="prototype-shell">
        <MobileScroll className="app-screen">
          <main className="app-main" aria-label="Carpool Crew app">
            <AuthLoadingScreen />
          </main>
        </MobileScroll>
      </div>
    );
  }

  return (
    <div className="prototype-shell">
      <AppErrorBoundary>
        <MobileScroll
          className="app-screen"
          key={activeTab}
          onRefresh={async () => {
            await loadWeek();
            switch (activeTab) {
              case "home": await loadHomeSchedule(); break;
              case "plan": await loadCheckin(); break;
              case "week": await loadSchedule(); await loadPublishedSchedule(); break;
              case "chat": setChatInboxKey((k) => k + 1); break;
              case "coordinate": await loadOverview(); await loadHomeSchedule(); await loadSchedule(); break;
            }
          }}
        >
          <main className="app-main" aria-label="Carpool Crew app">
            {renderContent()}
          </main>
        </MobileScroll>
      </AppErrorBoundary>
      {chatThreadId && identity ? (
        <div className="chat-thread-layer" data-testid="chat-thread-layer">
          <AppErrorBoundary>
            <ChatThreadScreen
              repository={repository}
              threadId={chatThreadId}
              myProfileId={identity.profile.id}
              onBack={() => { setChatThreadId(null); setChatInboxKey(k => k + 1); }}
              onThreadOpened={handleChatThreadOpened}
            />
          </AppErrorBoundary>
        </div>
      ) : null}
      {!reviewOpen && !accountOpen && !directoryOpen && !directoryParentId && !driveDetailId && !faqOpen && !chatThreadId ? (
        <nav className="bottom-nav" aria-label="Primary navigation"
          style={{ gridTemplateColumns: `repeat(${navItems.length}, 1fr)` }}>
          {navItems.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={activeTab === id ? "nav-button nav-button--active" : "nav-button"}
              aria-current={activeTab === id ? "page" : undefined}
              onClick={() => navigate(id)}
              data-testid={`nav-${id}`}
            >
              <Icon width="20" height="20" />
              <span>{label}</span>
              {id === "home" && myAssignments.some((a) => a.assignment.status === "tentative") ? <i aria-label="Action needed" /> : null}
              {id === "chat" && chatUnreadCount > 0 ? (
                <span className="nav-badge" aria-label={`${chatUnreadCount} unread messages`}>
                  {chatUnreadCount > 99 ? "99+" : chatUnreadCount}
                </span>
              ) : null}
            </button>
          ))}
        </nav>
      ) : null}
      {identity ? (
        <OfferCustomDriveSheet
          open={offerSheetOpen}
          onOpenChange={(open) => {
            if (!open) {
              setOfferSheetOpen(false);
              setOfferError(null);
            }
          }}
          dates={offerableDates}
          householdChildren={householdSetup
            ? householdSetup.children
            : (identity.membership?.household_id
              ? groupChildren.filter((c) => c.household_id === identity.membership?.household_id)
              : [])}
          vehicle={householdSetup ? resolveDriverVehicle(householdSetup.vehicles, identity.profile.id) : null}
          working={offerWorking}
          error={offerError}
          onSubmit={offerCustomDrive}
        />
      ) : null}
      <BottomSheet
        open={overlapPrompt !== null}
        onOpenChange={(open) => {
          if (!open) {
            setOverlapPrompt(null);
            setOverlapError(null);
          }
        }}
        title="Also cancel the other ride?"
        description={overlapPrompt ? `${overlapPrompt.childName} is also booked on ${overlapPrompt.otherLabel}.` : undefined}
      >
        <p className="helper-copy">Kids should ride in one car per trip. Cancel the other ride so that seat goes to another family?</p>
        {overlapError ? <div className="auth-error" role="alert" style={{ marginTop: 12 }}>{overlapError}</div> : null}
        <div style={{ display: "flex", gap: 8, marginTop: 12, alignItems: "center" }}>
          <button
            className="primary-button"
            data-testid="overlap-cancel-ride"
            disabled={overlapWorking}
            onClick={async () => {
              if (!overlapPrompt) return;
              setOverlapWorking(true);
              setOverlapError(null);
              try {
                await repository.cancelRideForChild(overlapPrompt.childId, overlapPrompt.otherAssignmentId);
                void repository.sendPushNotification(overlapPrompt.otherAssignmentId, null, "rider_cancelled", overlapPrompt.childId);
                await loadHomeSchedule();
                setOverlapPrompt(null);
              } catch (e) {
                setOverlapError(readableError(e));
              } finally {
                setOverlapWorking(false);
              }
            }}
          >
            {overlapWorking ? "Cancelling…" : "Cancel the other ride"}
          </button>
          <button className="text-button" disabled={overlapWorking} onClick={() => setOverlapPrompt(null)}>Keep both</button>
        </div>
      </BottomSheet>
    </div>
  );
}
