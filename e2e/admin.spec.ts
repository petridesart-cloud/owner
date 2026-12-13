import { expect, test } from "@playwright/test";
import { adminSignIn, serviceDb, signUp, uniqueEmail } from "./helpers";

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
  await page.getByLabel("After the event (optional)").fill("Calm water and a golden sky. Thank you all!");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.goto("/events");
  await expect(page.getByText("Calm water and a golden sky. Thank you all!")).toBeVisible();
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
