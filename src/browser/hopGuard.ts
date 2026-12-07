import type { CDPSession, Page, Request, Route } from "playwright";

/**
 * `main` is a request for the guarded page's own top-level document (a navigation, or a redirect
 * hop of one); `other` is everything else: iframes, subresources and other tabs. Popups are never
 * decided: they are refused outright.
 */
export type HopKind = "main" | "other";

export type HopGuardOptions<R extends string> = {
  /** The reason to refuse a request to `url`, or null to let it through. Called for every hop that is not a popup's. */
  decide(url: URL, kind: HopKind): R | null;
};

export type HopGuard<R extends string> = {
  /** The first refused hop of the guarded page's own top-level navigation. Popups and frames never set it. */
  refused(): { reason: R; url: string } | null;
  remove(): Promise<void>;
};

/**
 * Checks every request a page makes, and every redirect hop of it, before it is sent.
 *
 * Playwright routes see only the first request of a chain: it continues redirect hops itself
 * without calling any route handler, and a 3xx fulfilled from a route is followed the same way. So:
 * - The page's own requests (top-level, iframes, subresources) are paused through a CDP `Fetch`
 *   session on the page, which stops on each redirect hop as its own request, and refused hops fail
 *   with `BlockedByClient` before they leave the browser.
 * - Its popups are never let onto the network, and are closed. A popup gets no CDP session (it
 *   could only be attached after its first requests had started), so nothing could check its
 *   redirect hops; and fetching them from Node instead would send them outside the browser, with
 *   the context's cookies. Neither caller reads popups.
 * - A page route and a context route check each first request too. They run ahead of any route the
 *   caller adds later, and they cover other tabs, whose first request is the only one checked.
 */
export async function installHopGuard<R extends string>(page: Page, opts: HopGuardOptions<R>): Promise<HopGuard<R>> {
  let refused: { reason: R; url: string } | null = null;
  const noteMain = (reason: R, url: string): void => {
    refused ??= { reason, url };
  };

  const context = page.context();
  // Any page that appears while the guard is on is treated as a popup of the guarded page. Following
  // `opener()` is not enough: a popup that opens another popup and closes itself leaves no opener to
  // follow. Browser jobs run one at a time, so no unrelated tab opens during the guard.
  const existing = new Set(context.pages());
  const isNewPage = (candidate: Page): boolean => candidate !== page && !existing.has(candidate);

  const stopCdp = await pauseEveryHop(page, opts.decide, noteMain);

  const handler = async (route: Route): Promise<void> => {
    const request = route.request();
    const target = parseHttpUrl(request.url());
    // data:, blob: and about: stay inside the page.
    if (!target) return route.fallback().catch(ignoreClosed);
    const owner = ownerOf(request);
    if (owner === page) {
      const kind: HopKind = request.isNavigationRequest() && request.frame() === page.mainFrame() ? "main" : "other";
      const verdict = opts.decide(target, kind);
      if (verdict === null) return route.fallback().catch(ignoreClosed);
      if (kind === "main") noteMain(verdict, target.href);
      return route.abort("blockedbyclient").catch(ignoreClosed);
    }
    // A navigation with no frame yet is a new window's first request. It may be a popup of this page,
    // and nothing can tell yet, so it is refused like one.
    const popup = owner === null ? request.isNavigationRequest() : isNewPage(owner);
    if (popup) return route.abort("blockedbyclient").catch(ignoreClosed);
    if (opts.decide(target, "other") !== null) return route.abort("blockedbyclient").catch(ignoreClosed);
    return route.fallback().catch(ignoreClosed);
  };

  const closePopup = (popup: Page): void => {
    if (isNewPage(popup)) void popup.close().catch(ignoreClosed);
  };
  context.on("page", closePopup);
  try {
    await page.route("**/*", handler);
    await context.route("**/*", handler);
  } catch (err) {
    context.off("page", closePopup);
    await page.unroute("**/*", handler).catch(ignoreClosed);
    await stopCdp();
    throw err;
  }
  return {
    refused: () => refused,
    remove: async () => {
      context.off("page", closePopup);
      // Routing calls fail once the page or context is gone; there is nothing left to guard then.
      await page.unroute("**/*", handler).catch(ignoreClosed);
      await context.unroute("**/*", handler).catch(ignoreClosed);
      await stopCdp();
    },
  };
}

/** Pauses every request of the page, redirect hops included, and lets it go only when `decide` allows it. */
async function pauseEveryHop<R extends string>(
  page: Page,
  decide: HopGuardOptions<R>["decide"],
  noteMain: (reason: R, url: string) => void,
): Promise<() => Promise<void>> {
  const session: CDPSession = await page.context().newCDPSession(page);
  try {
    const { frameTree } = await session.send("Page.getFrameTree");
    const mainFrameId = frameTree.frame.id;
    session.on("Fetch.requestPaused", (event) => {
      let allow: boolean;
      try {
        const url = parseHttpUrl(event.request.url);
        const kind: HopKind = event.resourceType === "Document" && event.frameId === mainFrameId ? "main" : "other";
        const verdict = url ? decide(url, kind) : null;
        if (verdict !== null && kind === "main") noteMain(verdict, event.request.url);
        allow = verdict === null;
      } catch {
        // Fail closed: a request the guard could not judge is not sent.
        allow = false;
      }
      const answer = allow
        ? session.send("Fetch.continueRequest", { requestId: event.requestId })
        : session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" });
      answer.catch(ignoreClosed);
    });
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  } catch (err) {
    await session.detach().catch(ignoreClosed);
    throw err;
  }
  return async () => {
    // Disabling releases any request still paused; both calls fail harmlessly once the page is gone.
    await session.send("Fetch.disable").catch(ignoreClosed);
    await session.detach().catch(ignoreClosed);
  };
}

/** The page a request belongs to; null for a new window's first navigation, which has no frame yet. */
function ownerOf(request: Request): Page | null {
  try {
    return request.frame().page();
  } catch {
    return null;
  }
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Routing and CDP calls fail once the page or context is gone; there is nothing left to guard then. */
function ignoreClosed(): void {}
