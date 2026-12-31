-- wrk script. Without arguments every request comes from one of 10,000 addresses at random, so that
-- nobody is over the limit. With an address as argument all requests come from there.
local only, seed = nil, 0

function setup(thread)
    seed = seed + 1
    thread:set("seed", seed)
end

function init(args)
    only = args[1]
    math.randomseed(os.time() * 100 + seed)
end

function request()
    local client = only or string.format("10.%d.%d.%d", math.random(0, 3), math.random(0, 49), math.random(1, 50))
    local path = "/api/v1/products/" .. math.random(101, 104)
    return wrk.format("GET", path, { ["X-Forwarded-For"] = client, ["User-Agent"] = "Mozilla/5.0" })
end

function done(summary, latency)
    local e = summary.errors
    io.write(string.format(
        '{"requests":%d,"seconds":%.4f,"p50_ms":%.4f,"p99_ms":%.4f,"refused":%d,"failed":%d}\n',
        summary.requests, summary.duration / 1e6, latency:percentile(50) / 1e3, latency:percentile(99) / 1e3,
        e.status, e.connect + e.read + e.write + e.timeout))
end
