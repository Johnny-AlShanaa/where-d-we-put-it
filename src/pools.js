// The daily pools of the two Luxor jobs (the home list PDF and the picture of the house), one pair for real homes and
// one pair for the public web demo. They are separate on purpose: the web demo needs no login and can be pressed by
// anybody, so its traffic must never use up what real people get over iMessage and in their own dashboard, and the
// other way round. (Before this the demo and the real users drew from the same pools, 100 lists and 200 pictures a day.)
//
//   real homes (iMessage and the owner's dashboard):  LUXOR_DAILY_CAP (default 100 lists), LUXOR_HOUSE_DAILY_CAP (default 200 pictures)
//   the web demo (the sample home, the front page):   DEMO_LUXOR_DAILY_CAP (default 50 lists), DEMO_LUXOR_HOUSE_DAILY_CAP (default 100 pictures)
//
// All of them are per UTC day for the whole app. 0 switches that job off for that audience. `createJobs` builds the four
// makers server.js uses, so the wiring (which maker draws from which pool) is the same code in the server and in the tests.
import {
  createDailyBudget,
  createHomeExporter,
  DEMO_LISTS_PER_IP_HOUR,
  DEMO_LISTS_PER_SESSION_HOUR,
  HOME_LISTS_PER_HOUR,
  parseDailyCap,
} from './home-export.js';
import { createHouseMaker, DEMO_HOUSE_PER_IP_HOUR, DEMO_HOUSE_PER_SESSION_HOUR, HOUSE_PER_HOME_HOUR, parseHouseDailyCap } from './house-picture.js';

export const DEFAULT_DEMO_LIST_CAP = 50;
export const DEFAULT_DEMO_HOUSE_CAP = 100;
const HOUR_MS = 60 * 60 * 1000;

/**
 * @param {{env?: Record<string, string | undefined>, now?: () => number}} [opts]
 * @returns {{list: object, house: object, demoList: object, demoHouse: object}} four daily budgets (createDailyBudget)
 */
export function createPools({ env = process.env, now = Date.now } = {}) {
  return {
    list: createDailyBudget({ cap: parseDailyCap(env.LUXOR_DAILY_CAP), now }),
    house: createDailyBudget({ cap: parseHouseDailyCap(env.LUXOR_HOUSE_DAILY_CAP), now }),
    demoList: createDailyBudget({ cap: parseDailyCap(env.DEMO_LUXOR_DAILY_CAP, DEFAULT_DEMO_LIST_CAP), now }),
    demoHouse: createDailyBudget({ cap: parseDailyCap(env.DEMO_LUXOR_HOUSE_DAILY_CAP, DEFAULT_DEMO_HOUSE_CAP), now }),
  };
}

/**
 * The four makers: the home list and the picture of the house, for real homes (iMessage, the owner's dashboard) and for the
 * web demo. A real home is limited per home, a demo visitor per web session and per address.
 * @param {{env?: object, now?: () => number, render?: {list?: Function, house?: Function}, configured?: {list?: () => boolean, house?: () => boolean}}} [opts]
 *   `render` and `configured` are for tests; by default the real Luxor sandbox is used.
 */
export function createJobs({ env = process.env, now = Date.now, render = {}, configured = {} } = {}) {
  const pools = createPools({ env, now });
  const list = (extra) => ({ now, ...(render.list ? { render: render.list } : {}), ...(configured.list ? { configured: configured.list } : {}), ...extra });
  const house = (extra) => ({ now, ...(render.house ? { render: render.house } : {}), ...(configured.house ? { configured: configured.house } : {}), ...extra });
  return {
    pools,
    homeExporter: createHomeExporter(list({ budget: pools.list, limits: { home: { limit: HOME_LISTS_PER_HOUR, windowMs: HOUR_MS } } })),
    demoExporter: createHomeExporter(
      list({ budget: pools.demoList, limits: { session: { limit: DEMO_LISTS_PER_SESSION_HOUR, windowMs: HOUR_MS }, ip: { limit: DEMO_LISTS_PER_IP_HOUR, windowMs: HOUR_MS } } }),
    ),
    houseMaker: createHouseMaker(house({ budget: pools.house, limits: { home: { limit: HOUSE_PER_HOME_HOUR, windowMs: HOUR_MS } } })),
    demoHouseMaker: createHouseMaker(
      house({ budget: pools.demoHouse, limits: { session: { limit: DEMO_HOUSE_PER_SESSION_HOUR, windowMs: HOUR_MS }, ip: { limit: DEMO_HOUSE_PER_IP_HOUR, windowMs: HOUR_MS } } }),
    ),
  };
}
