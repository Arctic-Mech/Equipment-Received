/**
 * The service worker's push and click handling.
 *
 * Ported from the Fantasy Contests site (scripts/sw-check.ts): types removed, this site's address.
 *
 * A real push cannot be delivered from this container — Chromium here cannot
 * reach a push service to subscribe — so the worker is loaded with a stand-in
 * `self` and the events it listens for are dispatched by hand. That covers the
 * part of the path this repository actually owns: what a notification says,
 * how repeats collapse, and where a tap lands.
 *
 *   node tests/sw-check.mjs
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let pass = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) pass += 1;
  else failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

function loadWorker() {
  const listeners = {};
  const shown = [];
  const posted = [];
  const opened = [];
  const navigated = [];
  let focused = false;
  const badges = [];
  let claimed = false;
  let skipped = false;

  const windows = [];

  const self = {
    registration: {
      scope: 'https://arctic-mech.github.io/Equipment-Received/',
      showNotification: (title, options) => {
        shown.push({ title, options });
        return Promise.resolve();
      },
      getNotifications: () => Promise.resolve(shown.map(() => ({}))),
    },
    clients: {
      matchAll: () => Promise.resolve(windows),
      openWindow: (url) => {
        opened.push(url);
        return Promise.resolve(null);
      },
      claim: () => {
        claimed = true;
        return Promise.resolve();
      },
    },
    navigator: {
      setAppBadge: (count) => {
        badges.push(count);
        return Promise.resolve();
      },
    },
    skipWaiting: () => {
      skipped = true;
    },
    addEventListener: (type, handler) => {
      listeners[type] = [...(listeners[type] ?? []), handler];
    },
  };

  const source = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, { self, URL, Promise, console });

  const fire = async (type, event) => {
    const waits = [];
    const full = { ...event, waitUntil: (p) => waits.push(p) };
    for (const handler of listeners[type] ?? []) handler(full);
    await Promise.all(waits);
  };

  return {
    fire,
    shown,
    posted,
    opened,
    navigated,
    windows,
    state: () => ({ claimed, skipped, focused }),
    badges,
    addWindow: (url) =>
      windows.push({
        url,
        focus: () => {
          focused = true;
          return Promise.resolve();
        },
        navigate: (to) => {
          navigated.push(to);
          return Promise.resolve();
        },
        postMessage: (message) => posted.push(message),
      }),
    listeners,
  };
}

await (async () => {
  /* ------------------------------------------------- a normal arrival ----- */
  {
    const worker = loadWorker();
    worker.addWindow('https://arctic-mech.github.io/Equipment-Received/');
    const payload = {
      title: '25-0150 Riverside Medical',
      body: 'New arrival: Ductwork',
      url: 'https://arctic-mech.github.io/Equipment-Received/?job=25-0150',
      tag: 'job-25-0150',
    };
    await worker.fire('push', { data: { json: () => payload } });

    check('a push raises exactly one notification', worker.shown.length === 1, `${worker.shown.length}`);
    const shown = worker.shown[0];
    check('it uses the sender’s words', shown?.title === payload.title && shown?.options.body === payload.body);
    check(
      'repeats about one job collapse',
      shown?.options.tag === 'job-25-0150',
      String(shown?.options.tag),
    );
    check('tapping it knows where to go', shown?.options.data?.url === payload.url);
    check('an open app is told as well', worker.posted.length === 1);
    check('the Home Screen icon gets a badge', worker.badges[0] === 1, JSON.stringify(worker.badges));
    await worker.fire('push', { data: { json: () => ({ ...payload, tag: 'job-26-0147' }) } });
    check('a second one counts up', worker.badges[1] === 2, JSON.stringify(worker.badges));
    check(
      'the message carries the payload',
      JSON.stringify(worker.posted[0]?.payload) === JSON.stringify(payload),
    );
  }

  /* --------------------------------------- a push with nothing attached -- */
  {
    const worker = loadWorker();
    await worker.fire('push', { data: null });
    check('a payloadless push still says something', worker.shown.length === 1);
    check(
      'and it is not blank',
      Boolean(worker.shown[0]?.title) && Boolean(worker.shown[0]?.options.body),
      JSON.stringify(worker.shown[0]),
    );
  }

  /* ------------------------------------------------ a malformed payload -- */
  {
    const worker = loadWorker();
    await worker.fire('push', {
      data: {
        json: () => {
          throw new Error('not json');
        },
      },
    });
    check('rubbish in the payload does not lose the notification', worker.shown.length === 1);
  }

  /* ------------------------------------------------------------- tapping -- */
  {
    const worker = loadWorker();
    worker.addWindow('https://arctic-mech.github.io/Equipment-Received/');
    let closed = false;
    await worker.fire('notificationclick', {
      notification: {
        close: () => {
          closed = true;
        },
        data: { url: 'https://arctic-mech.github.io/Equipment-Received/?job=25-0150' },
      },
    });
    check('the notification is dismissed', closed);
    check('an app already open is reused, not duplicated', worker.opened.length === 0);
    const told = worker.posted.find((m) => m.type === 'open');
    check('and it is told to go to the job', told?.url?.includes('?job=25-0150') === true, JSON.stringify(worker.posted));
    check('the window is brought forward', worker.state().focused);
  }

  /* -------------------------------------------- tapping with nothing open -- */
  {
    const worker = loadWorker();
    await worker.fire('notificationclick', {
      notification: { close: () => undefined, data: { url: 'https://arctic-mech.github.io/Equipment-Received/?job=26-0147' } },
    });
    check('with no app open, one is opened', worker.opened.length === 1, JSON.stringify(worker.opened));
    check('at the right place', worker.opened[0]?.includes('?job=26-0147') === true);
  }

  /* ------------------------------------- a window from somewhere else is ignored */
  {
    const worker = loadWorker();
    worker.addWindow('https://example.com/');
    await worker.fire('notificationclick', {
      notification: { close: () => undefined, data: { url: 'https://arctic-mech.github.io/Equipment-Received/?job=26-0147' } },
    });
    check('an unrelated tab is not hijacked', worker.navigated.length === 0 && worker.posted.length === 0 && worker.opened.length === 1);
  }

  /* ------------------------------------------------------------ lifecycle -- */
  {
    const worker = loadWorker();
    await worker.fire('install', {});
    await worker.fire('activate', {});
    check('a new worker takes over immediately', worker.state().skipped && worker.state().claimed);
  }

  console.log(`\n${pass} checks passed`);
  if (failures.length > 0) {
    console.error(`${failures.length} FAILED:`);
    for (const failure of failures) console.error(`  ✗ ${failure}`);
    process.exit(1);
  }
  console.log('PASS  sw-check');
})();
