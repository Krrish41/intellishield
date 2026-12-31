-- wrk script for 20 visitors who pause between two requests, on average 100 ms. Each connection
-- sends as a random one of them, which makes about 10 requests per second for each.
function init(args)
    math.randomseed(os.time())
end

function delay()
    return math.random(20, 180)
end

function request()
    local client = "198.51.100." .. math.random(1, 20)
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
