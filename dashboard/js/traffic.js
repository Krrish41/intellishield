// Generated clients for the simulation in the browser. The same kinds as in ml_engine/traffic.py.
// Each function gives what one address sends in `seconds`, sorted by time.

const BROWSERS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/128.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.5 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64) Firefox/129.0",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/128.0 Safari/537.36",
];

const between = (low, high) => low + Math.random() * (high - low);
const whole = (low, high) => Math.floor(between(low, high + 1));
const pick = (list) => list[whole(0, list.length - 1)];
const normal = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());

function visitor(seconds) {
  const ua = pick(BROWSERS);
  const requests = [];
  let t = between(0, 3);
  const call = (method, path, body = 0, status = 200) => {
    requests.push({ t, method, path, ua, body, status });
    t += between(0.01, 0.12);
  };
  if (Math.random() < 0.4) {
    for (let tries = pick([0, 0, 0, 1, 2]); tries > 0; tries--) {
      call("POST", "/api/v1/auth/login", whole(45, 80), 401);
      t += between(2, 6);
    }
    call("POST", "/api/v1/auth/login", whole(45, 80));
    call("GET", "/api/v1/user/profile");
  }
  while (t < seconds) {
    const page = Math.random();
    if (page < 0.45) {
      call("GET", "/api/v1/products");
      for (let n = whole(2, 12); n > 0; n--) call("GET", `/api/v1/products/${whole(101, 104)}`);
    } else if (page < 0.85) {
      call("GET", `/api/v1/products/${whole(101, 104)}`);
      call("GET", "/api/v1/user/profile");
    } else {
      call("GET", "/api/v1/user/profile");
      call("POST", "/api/v1/checkout", whole(80, 600));
    }
    t += Math.exp(1.2 + 0.8 * normal());
  }
  return requests.filter((r) => r.t < seconds);
}

function onTimer(seconds, every, jitter, ua, request) {
  const requests = [];
  for (let t = between(0, every); t < seconds; t += every * between(1 - jitter, 1 + jitter)) {
    const [method, path, body, status] = request(requests.length);
    requests.push({ t, method, path, ua, body, status });
  }
  return requests;
}

const productPage = (n) => ["GET", `/api/v1/products/${101 + (n % 4)}`, 0, 200];
const guess = () => ["POST", "/api/v1/auth/login", whole(45, 80), 401];
const FORGOTTEN = ["admin", "backup", ".git/config", "wp-login.php", "old", "test", "config.php", "db.sql"];

export const KINDS = [
  {
    id: "visitor",
    harmless: true,
    about: "Opens pages, then reads for a while",
    make: visitor,
  },
  {
    id: "office",
    harmless: true,
    about: "15 to 40 visitors behind one address",
    make: (s) =>
      Array.from({ length: whole(15, 40) }, () => visitor(s))
        .flat()
        .sort((a, b) => a.t - b.t),
  },
  {
    id: "poller",
    harmless: true,
    about: "An app that asks for news every 1 to 5 seconds",
    make: (s) => onTimer(s, between(1, 5), 0.02, "ShopApp/3.2", () => ["GET", "/api/v1/user/profile", 0, 200]),
  },
  {
    id: "flood",
    about: "50 to 300 requests per second for one page",
    make: (s) => {
      const [ua, rate, requests] = [pick(BROWSERS), between(50, 300), []];
      for (let t = 0; t < s; t -= Math.log(1 - Math.random()) / rate) {
        requests.push({ t, method: "GET", path: "/api/v1/products", ua, body: 0, status: 200 });
      }
      return requests;
    },
  },
  {
    id: "scraper",
    about: "Walks through all products on a fixed timer",
    make: (s) => onTimer(s, between(0.1, 0.4), 0.05, "python-requests/2.32", productPage),
  },
  {
    id: "careful scraper",
    about: "The same with random pauses and a browser name",
    make: (s) => onTimer(s, between(0.2, 0.65), 0.8, pick(BROWSERS), productPage),
  },
  {
    id: "password guesser",
    about: "2 to 10 wrong passwords per second",
    make: (s) => onTimer(s, between(0.1, 0.5), 0.3, "python-requests/2.32", guess),
  },
  {
    id: "slow password guesser",
    about: "One wrong password every 1 to 3 seconds",
    make: (s) => onTimer(s, between(1.2, 3), 0.5, pick(BROWSERS), guess),
  },
  {
    id: "path prober",
    about: "Looks for forgotten files such as /db.sql",
    make: (s) => onTimer(s, between(0.05, 0.3), 0.4, pick(BROWSERS), () => ["GET", `/${pick(FORGOTTEN)}`, 0, 404]),
  },
];

/** Addresses from RFC 5737, which nobody on the internet has. */
export function addressOf(kind, number) {
  const group = KINDS.filter((k) => Boolean(k.harmless) === Boolean(kind.harmless));
  return `${kind.harmless ? "198.51.100" : "203.0.113"}.${10 + 10 * group.indexOf(kind) + (number % 10)}`;
}
