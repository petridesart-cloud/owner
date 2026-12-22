import { expect, test } from "@playwright/test";
import { adminSignIn, serviceDb, signUp, uniqueEmail } from "./helpers";
import { addDaysKey, localToUtc, todayKey } from "../src/lib/time";

const ADMIN = process.env.E2E_ADMIN_EMAIL ?? "studio@example.com";
const CODE = process.env.E2E_ADMIN_CODE ?? "24681357";

test("clients cannot open the studio admin", async ({ page }) => {
  await signUp(page, uniqueEmail("nosy"));
  await page.goto("/admin");
  await expect(page).not.toHaveURL(/\/admin/);
});

test("the studio signs in with email + password and lands in the studio", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(ADMIN);
  await page.getByLabel("Password").fill("11112222");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Email or password isn't right.")).toBeVisible();
  await expect(page.getByText(/no email is sent/i)).toHaveCount(0);
  // A-031: a refund to pay back shows on Today and can be marked refunded (same sign-in: the per-email limit).
  const db = serviceDb();
  const { data: prof } = await db.from("profiles").insert({ full_name: "Refund Client", email: uniqueEmail("refund") }).select("id").single();
  const what = `E2E refund event ${Date.now() % 100000}`;
  const { data: pay } = await db.from("payments").insert({ profile_id: prof!.id, provider: "offline", amount_cents: 4000, status: "needs_refund", purpose: "booking", description: what, method: "revolut" }).select("id").single();
  await adminSignIn(page, ADMIN, CODE);
  const list = page.locator("section", { has: page.getByRole("heading", { name: "Refunds to pay back" }) });
  await expect(list.getByText(`${what} · €40 · paid by Revolut`)).toBeVisible();
  page.once("dialog", (d) => d.accept());
  await list.getByRole("button", { name: `Mark as refunded: Refund Client: ${what}` }).click();
  await expect.poll(async () => (await db.from("payments").select("status").eq("id", pay!.id).single()).data?.status).toBe("refunded");
  await expect(page.getByText(what)).toHaveCount(0); // settled: it leaves the list

  await page.getByRole("link", { name: "Classes" }).click();
  await expect(page.getByRole("heading", { name: "Classes" })).toBeVisible();
});


// Her note (9 Nov): she can find any past event and change the words shown under it in Previous events.
test("the studio edits a past event's text from Past events, and Previous events shows it", async ({ page }) => {
  const db = serviceDb();
  const { data: type } = await db.from("class_types").select("id").eq("kind", "event").limit(1).single();
  const start = new Date(Date.now() - 40 * 86_400_000);
  const title = `Sunset SUP ${Date.now()}`;
  const { data: ev } = await db.from("class_sessions").insert({
    class_type_id: type!.id, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 90 * 60_000).toISOString(),
    capacity: 8, price_cents: 0, title, status: "scheduled",
  }).select("id").single();
  await adminSignIn(page, process.env.E2E_ADMIN_EMAIL ?? "studio@example.com", process.env.E2E_ADMIN_CODE ?? "24681357");
  await page.goto("/admin/classes");
  await page.getByRole("link", { name: /Past events/ }).click();
  await page.getByRole("link", { name: new RegExp(title) }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/classes/${ev!.id}`));
  await page.getByLabel("After the event (optional)").fill(`Calm water and a golden sky at ${title}`);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.goto("/events");
  await expect(page.getByText(`Calm water and a golden sky at ${title}`)).toBeVisible();
});

// Review, 23 Dec: the form is reset after a save, and the type fell back to the first one on the next save.
test("saving a class twice in a row keeps its type", async ({ page }) => {
  const db = serviceDb();
  const { data: type } = await db.from("class_types").select("id, name").eq("slug", "reformer").single();
  const start = new Date(Date.now() + 9 * 86_400_000 + Math.floor(Math.random() * 3_000_000));
  const { data: s } = await db.from("class_sessions").insert({ class_type_id: type!.id, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 50 * 60_000).toISOString(), capacity: 3 }).select("id").single();
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Nicosia" }).format(start);
  await adminSignIn(page, process.env.E2E_ADMIN_EMAIL ?? "studio@example.com", process.env.E2E_ADMIN_CODE ?? "24681357");
  await page.goto(`/admin/classes?day=${day}`);
  await page.locator(`a[href="/admin/classes/${s!.id}"]`).click(); // from the list: that's how she opens it
  const pick = page.locator("#class_type_id");
  for (let i = 0; i < 2; i++) {
    const posted = page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes(s!.id));
    await page.getByRole("button", { name: "Save changes" }).click();
    await posted;
    await expect(page.getByText("Saved.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save changes" })).toBeEnabled();
    await expect(pick).toHaveValue(type!.id);
  }
  expect((await db.from("class_sessions").select("class_type_id").eq("id", s!.id).single()).data!.class_type_id).toBe(type!.id);
  await db.from("class_sessions").delete().eq("id", s!.id);
});

// Her notes (13 Dec): void a package approved by mistake (and its payment); end a package now.
test("the studio voids a package approved by mistake and ends another one now", async ({ page }) => {
  const db = serviceDb();
  const { data: p } = await db.from("profiles").insert({ full_name: "Vera Void", email: uniqueEmail("void"), phone: "+357 99 777111", onboarded_at: new Date().toISOString() }).select("id").single();
  const product = (await db.from("products").select("id, name").eq("tag", "package").eq("credit_kind", "mat").eq("active", true).order("sort_order").limit(1).single()).data!;
  const pay = (await db.from("payments").insert({ profile_id: p!.id, provider: "offline", amount_cents: 5000, purpose: "pack", product_id: product.id, description: product.name, status: "pending" }).select("id").single()).data!.id;
  await db.rpc("confirm_payment", { p_payment: pay, p_method: "cash" });
  await db.rpc("grant_lot", { p_profile: p!.id, p_kind: "reformer", p_credits: 4, p_expires: null as unknown as string, p_note: "Reformer · 4 classes · 1 month", p_validity_days: 30 });

  await adminSignIn(page, process.env.E2E_ADMIN_EMAIL ?? "studio@example.com", process.env.E2E_ADMIN_CODE ?? "24681357");
  await page.goto(`/admin/clients/${p!.id}`);
  const adjust = page.locator("section", { has: page.getByRole("heading", { name: "Adjust package" }) });
  await adjust.getByLabel("What do you want to do?").selectOption("void");
  const lotValue = await adjust.getByLabel("Package").locator("option", { hasText: product.name }).getAttribute("value");
  await adjust.getByLabel("Package").selectOption(lotValue!);
  await adjust.getByLabel("Reason (kept in their history)").fill("Approved by mistake");
  page.once("dialog", (d) => d.accept());
  await adjust.getByRole("button", { name: "Void this package" }).click();
  await expect(page.getByText(/Voided, and its payment cancelled/)).toBeVisible();
  expect((await db.from("payments").select("status").eq("id", pay).single()).data!.status).toBe("cancelled");

  await adjust.getByLabel("What do you want to do?").selectOption("end_now");
  await adjust.getByLabel("Reason (kept in their history)").fill("Stopped coming");
  page.once("dialog", (d) => d.accept());
  await adjust.getByRole("button", { name: "End this package now" }).click();
  await expect(page.getByText(/The package has ended/)).toBeVisible();
  const lots = (await db.from("credit_lots").select("remaining, voided_at").eq("profile_id", p!.id)).data!;
  expect(lots.every((l) => l.remaining === 0)).toBe(true);
  expect(lots.filter((l) => l.voided_at).length).toBe(1);
});

// Her note (21 Dec): run one class on a closed day, then change the closure and open it again.
test("the studio reopens one class on a closed day, then changes the closure and opens the days again", async ({ page }) => {
  const db = serviceDb();
  const [d1, d2] = [addDaysKey(todayKey(), 45), addDaysKey(todayKey(), 46)];
  const type = (await db.from("class_types").select("id").eq("slug", "reformer").single()).data!.id;
  const mk = async (day: string, hhmm: string) => {
    const at = localToUtc(day, hhmm);
    return (await db.from("class_sessions").insert({ class_type_id: type, starts_at: at, ends_at: new Date(Date.parse(at) + 50 * 60_000).toISOString(), capacity: 3, title: "Closure UI" }).select("id").single()).data!.id;
  };
  const mm = String(10 + Math.floor(Math.random() * 49)); // unique times, so a re-run never clashes
  const [morning, evening, nextDay] = [await mk(d1, `06:${mm}`), await mk(d1, `20:${mm}`), await mk(d2, `06:${mm}`)];
  const name = `Closed UI ${Date.now()}`;
  const closure = (await db.from("closures").insert({ name, starts_on: d1, ends_on: d2 }).select("id").single()).data!.id;
  await db.rpc("confirm_closure", { p_closure: closure });
  const status = async (id: string) => (await db.from("class_sessions").select("status").eq("id", id).single()).data!.status;
  expect(await status(morning)).toBe("cancelled");

  try {
    await adminSignIn(page, process.env.E2E_ADMIN_EMAIL ?? "studio@example.com", process.env.E2E_ADMIN_CODE ?? "24681357");
    await page.goto(`/admin/classes/${morning}`);
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Reopen this class" }).click();
    await expect(page.getByText(/The studio is closed this day, but you opened this class: clients can book it/)).toBeVisible();
    expect(await status(morning)).toBe("scheduled");
    expect(await status(evening)).toBe("cancelled");

    // Shorter: only the first day stays closed; the next day's class comes back.
    await page.goto("/admin/closures");
    await page.getByText(name).click();
    const row = page.locator("li", { hasText: name });
    await row.getByLabel("To (inclusive)").fill(d1);
    page.once("dialog", (d) => d.accept());
    await row.getByRole("button", { name: "Save changes" }).click();
    await expect(row.getByText(/Saved: \d+ class(es)? back on the timetable/)).toBeVisible();
    expect(await status(nextDay)).toBe("scheduled");

    // Open the studio again: the evening class comes back too.
    page.once("dialog", (d) => d.accept());
    await row.getByRole("button", { name: "Open these days again" }).click();
    await expect(row).toHaveCount(0); // it leaves the Confirmed list
    expect(await status(evening)).toBe("scheduled");
    expect((await db.from("closures").select("id").eq("id", closure)).data!.length).toBe(0);
  } finally {
    await db.from("closures").delete().eq("id", closure); // never leave a test closure behind
  }
});

// Her note (22 Dec): a class at her own hours on a closed day, paid with package classes: no price asked.
test("the studio adds a Mat class at other hours on a closed day, without a price, and a client books it with a package class", async ({ page, browser }) => {
  const db = serviceDb();
  const day = addDaysKey(todayKey(), 24);
  const hhmm = `13:${String(5 * (2 + Math.floor(Math.random() * 9))).padStart(2, "0")}`;
  const closure = (await db.from("closures").insert({ name: `Own hours UI ${Date.now()}`, starts_on: day, ends_on: day }).select("id").single()).data!.id;
  await db.rpc("confirm_closure", { p_closure: closure });
  let made: string | undefined;
  try {
    await adminSignIn(page, process.env.E2E_ADMIN_EMAIL ?? "studio@example.com", process.env.E2E_ADMIN_CODE ?? "24681357");
    await page.goto(`/admin/classes?day=${day}`);
    await page.getByRole("link", { name: "New class" }).click();
    await expect(page.getByLabel("Date", { exact: true })).toHaveValue(day);
    await expect(page.getByText(/Clients can still book the classes you add/)).toBeVisible();
    // Only an event asks for a fee; Mat and Reformer bring their own spots.
    await page.getByLabel("Class type").selectOption({ label: "Reformer Pilates" });
    await expect(page.getByLabel("Spots")).toHaveValue("3");
    const event = (await db.from("class_types").select("id").eq("kind", "event").limit(1).single()).data!.id;
    await page.getByLabel("Class type").selectOption(event);
    await expect(page.getByLabel("Event fee (€)")).toBeVisible();
    const mat = (await db.from("class_types").select("id, default_capacity").eq("slug", "mat").single()).data!;
    await page.getByLabel("Class type").selectOption(mat.id);
    await expect(page.locator('input[name="price"]')).toHaveCount(0);
    await expect(page.getByText(/No price needed/)).toBeVisible();
    await expect(page.getByLabel("Spots")).toHaveValue(String(mat.default_capacity));
    await page.getByLabel("Start time").fill(hhmm);
    await page.getByRole("button", { name: "Create class" }).click();
    await page.waitForURL(/\/admin\/classes\/[0-9a-f-]{36}/);
    made = page.url().split("/").pop()!;

    const client = await (await browser.newContext()).newPage();
    const email = uniqueEmail("own-hours");
    await signUp(client, email);
    const me = (await db.from("profiles").select("id").eq("email", email).single()).data!.id;
    await db.rpc("grant_lot", { p_profile: me, p_kind: "mat", p_credits: 4, p_expires: null as unknown as string, p_note: "Mat", p_validity_days: 30 });
    await client.goto(`/book/${made}`);
    await client.getByRole("button", { name: /Secure your spot/ }).click();
    await client.waitForURL(/confirmed/);
    expect((await db.from("credit_lots").select("remaining").eq("profile_id", me).single()).data!.remaining).toBe(3);
  } finally {
    await db.from("closures").delete().eq("id", closure);
  }
});

// Her note (22 Dec): clients choose reminders and booking updates at sign-up and later; she sees who isn't emailed.
test("a client turns booking emails off at sign-up and on again later; the studio is told who to message", async ({ page, browser }) => {
  const db = serviceDb();
  const client = await (await browser.newContext()).newPage();
  const email = uniqueEmail("choices");
  await signUp(client, email, "/", "Quinn Quiet", async (p) => {
    await expect(p.locator("#reminder_emails")).toBeChecked();
    await expect(p.locator("#booking_emails")).toBeChecked();
    await expect(p.locator("#marketing_email")).not.toBeChecked();
    await p.locator("#booking_emails").uncheck();
  });
  const prefs = async () => (await db.from("profiles").select("id, reminder_emails, booking_emails").eq("email", email).single()).data!;
  const me = await prefs();
  expect(me).toMatchObject({ reminder_emails: true, booking_emails: false });

  const type = (await db.from("class_types").select("id").eq("slug", "reformer").single()).data!.id;
  const at = new Date(Date.now() + 12 * 86_400_000 + Math.floor(Math.random() * 3_000) * 1000);
  const s = (await db.from("class_sessions").insert({ class_type_id: type, starts_at: at.toISOString(), ends_at: new Date(at.getTime() + 3_000_000).toISOString(), capacity: 3, title: "Quiet test" }).select("id").single()).data!.id;
  await db.rpc("book_session", { p_profile: me.id, p_session: s, p_mode: "manual", p_source: "manual" });
  await adminSignIn(page, process.env.E2E_ADMIN_EMAIL ?? "studio@example.com", process.env.E2E_ADMIN_CODE ?? "24681357");
  await page.goto(`/admin/classes/${s}`);
  await expect(page.getByText("No booking emails")).toBeVisible();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Cancel this class" }).click();
  await expect(page.getByText(/Not emailed about the cancellation: Quinn Quiet/)).toBeVisible();
  // The messages go out after the page answers: the text-message copy (only logged, SMS is off) shows that step ran.
  const sent = async () => (await db.from("notifications").select("channel").eq("profile_id", me.id).eq("template", "class_cancelled")).data!.map((n) => n.channel);
  await expect.poll(sent).toEqual(["sms"]); // and no email

  await client.goto("/account?open=notifications");
  await expect(client.locator("#booking_emails")).not.toBeChecked();
  await client.locator("#booking_emails").check();
  await client.locator("#reminder_emails").uncheck();
  await client.locator("#notifications").getByRole("button", { name: "Save" }).click();
  await expect(client.getByText("Saved.")).toBeVisible();
  expect(await prefs()).toMatchObject({ reminder_emails: false, booking_emails: true });
});
