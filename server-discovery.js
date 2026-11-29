const os = require('os');
const net = require('net');
const http = require('http');
const https = require('https');

/** gv-admin 默认服务端口 */
const GV_SERVER_PORT = 8000;

/** 站点配置探测路径（保留导出，供参考） */
const GV_SITE_CONFIG_PROBE_PATH = '/api/v1/system-config/find-one/site_config';

/** 轻量探测：服务器时间（Public，响应体小） */
const GV_SERVER_TIME_PROBE_PATH = '/api/v1/common/server-time';

/** 手动校验：单 IP HTTPS 超时（毫秒） */
const PROBE_TIMEOUT_MS = 2000;

/** 自动扫描：TCP 8000 连通超时（毫秒） */
const SCAN_PORT_TIMEOUT_MS = 450;

/** 自动扫描：server-time HTTPS 超时（毫秒） */
const SCAN_API_TIMEOUT_MS = 900;

/** 网段扫描并发上限 */
const SCAN_CONCURRENCY = 48;

/** 探测响应体最大读取长度（字节） */
const PROBE_BODY_MAX_BYTES = 8192;

/** SPA 入口路径后缀（host 含端口，如 192.168.1.5:8000） */
const ROOT_URL_WEB_PATH = '/gv-public/web/#/';

/**
 * 由 host（IP 或 IP:端口）拼装 Electron config.root_url。
 * @param {string} host
 * @returns {string}
 */
function buildRootUrlFromHost(host) {
  const trimmed = typeof host === 'string' ? host.trim() : '';
  if (!trimmed) {
    return '';
  }
  return `https://${trimmed}${ROOT_URL_WEB_PATH}`;
}

/**
 * 收集本机非回环 IPv4 所在 /24 网段前缀（去重）。
 * @returns {string[]} 如 ['192.168.1', '10.0.0']
 */
function collectIpv4SubnetPrefixes() {
  const prefixSet = new Set();
  const interfaces = os.networkInterfaces();
  for (const interfaceName of Object.keys(interfaces)) {
    const interfaceInfos = interfaces[interfaceName];
    if (!interfaceInfos) {
      continue;
    }
    for (const info of interfaceInfos) {
      const family = info.family;
      const isIpv4 = family === 'IPv4' || family === 4;
      if (!isIpv4 || info.internal) {
        continue;
      }
      const address = info.address;
      if (!address || typeof address !== 'string') {
        continue;
      }
      const parts = address.split('.');
      if (parts.length !== 4) {
        continue;
      }
      prefixSet.add(`${parts[0]}.${parts[1]}.${parts[2]}`);
    }
  }
  return [...prefixSet];
}

/**
 * 生成待扫描 IP 列表：各网段 .0～.255，按前缀顺序、末位递增。
 * @returns {{ subnets: string[], ips: string[] }}
 */
function buildScanIpList() {
  const subnets = collectIpv4SubnetPrefixes();
  const ips = [];
  for (const prefix of subnets) {
    for (let lastOctet = 0; lastOctet <= 255; lastOctet += 1) {
      ips.push(`${prefix}.${lastOctet}`);
    }
  }
  return { subnets, ips };
}

/**
 * 判断响应体是否为 server-time（含 ApiResponseModel 包装）。
 * @param {string} bodyText
 * @returns {boolean}
 */
function isServerTimeProbeBody(bodyText) {
  if (!bodyText || typeof bodyText !== 'string') {
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') {
    return false;
  }
  if (typeof parsed.time === 'number' && Number.isFinite(parsed.time)) {
    return true;
  }
  if (parsed.data && typeof parsed.data === 'object') {
    const timeValue = parsed.data.time;
    if (typeof timeValue === 'number' && Number.isFinite(timeValue)) {
      return true;
    }
  }
  return false;
}

/**
 * TCP 探测端口是否可连接。
 * @param {string} ip
 * @param {number} port
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function probePortOpen(ip, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (open) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(open === true);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, ip);
  });
}

/**
 * HTTPS GET 探测，校验响应体。
 * @param {string} url
 * @param {boolean} useHttps
 * @param {number} timeoutMs
 * @param {(bodyText: string) => boolean} validateBody
 * @returns {Promise<boolean>}
 */
function probeUrlGet(url, useHttps, timeoutMs, validateBody) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(ok === true);
    };
    const lib = useHttps ? https : http;
    const requestOptions = useHttps ? { rejectUnauthorized: false } : {};
    const request = lib.get(url, requestOptions, (response) => {
      const statusCode = response.statusCode;
      const chunks = [];
      let totalBytes = 0;
      response.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes <= PROBE_BODY_MAX_BYTES) {
          chunks.push(chunk);
        }
      });
      response.on('end', () => {
        if (statusCode < 200 || statusCode >= 300) {
          finish(false);
          return;
        }
        const bodyText = Buffer.concat(chunks).toString('utf8');
        finish(validateBody(bodyText));
      });
      response.on('error', () => finish(false));
    });
    request.on('error', () => finish(false));
    request.setTimeout(timeoutMs, () => {
      request.destroy();
      finish(false);
    });
  });
}

/**
 * 网段自动扫描：8000 可连 + HTTPS server-time 可访问。
 * @param {string} ip
 * @param {{ signal?: { aborted: boolean } }} [options]
 * @returns {Promise<{ ok: boolean, ip: string, port: number, scheme: string }>}
 */
async function probeGvServerForScan(ip, options) {
  const port = GV_SERVER_PORT;
  const signal = options?.signal;

  if (signal?.aborted) {
    return { ok: false, ip, port, scheme: '' };
  }

  const portOpen = await probePortOpen(ip, port, SCAN_PORT_TIMEOUT_MS);
  if (signal?.aborted) {
    return { ok: false, ip, port, scheme: '' };
  }
  if (!portOpen) {
    return { ok: false, ip, port, scheme: '' };
  }

  const httpsUrl = `https://${ip}:${port}${GV_SERVER_TIME_PROBE_PATH}`;
  const apiOk = await probeUrlGet(httpsUrl, true, SCAN_API_TIMEOUT_MS, isServerTimeProbeBody);
  if (signal?.aborted) {
    return { ok: false, ip, port, scheme: '' };
  }
  if (apiOk) {
    return { ok: true, ip, port, scheme: 'https' };
  }
  return { ok: false, ip, port, scheme: '' };
}

/**
 * 手动输入校验：8000 + HTTPS server-time（与自动扫描同一口径）。
 * @param {string} ip
 * @param {{ port?: number, timeoutMs?: number, signal?: { aborted: boolean } }} [options]
 * @returns {Promise<{ ok: boolean, ip: string, port: number, scheme: string }>}
 */
async function probeServerAtIp(ip, options) {
  const port = options?.port ?? GV_SERVER_PORT;
  const timeoutMs = options?.timeoutMs ?? PROBE_TIMEOUT_MS;
  const signal = options?.signal;

  if (signal?.aborted) {
    return { ok: false, ip, port, scheme: '' };
  }

  const portOpen = await probePortOpen(ip, port, SCAN_PORT_TIMEOUT_MS);
  if (!portOpen) {
    return { ok: false, ip, port, scheme: '' };
  }

  const httpsUrl = `https://${ip}:${port}${GV_SERVER_TIME_PROBE_PATH}`;
  const apiOk = await probeUrlGet(httpsUrl, true, timeoutMs, isServerTimeProbeBody);
  if (signal?.aborted) {
    return { ok: false, ip, port, scheme: '' };
  }
  if (apiOk) {
    return { ok: true, ip, port, scheme: 'https' };
  }
  return { ok: false, ip, port, scheme: '' };
}

/**
 * 有限并发扫描，返回首个命中 IP。
 * @param {{ onProgress?: (payload: object) => void, signal?: { aborted: boolean } }} [options]
 * @returns {Promise<{ found: boolean, ip: string, host: string, rootUrl: string, subnets: string[], scannedCount: number }>}
 */
async function scanSubnetForGvServer(options) {
  const onProgress = options?.onProgress;
  const { subnets, ips } = buildScanIpList();
  const total = ips.length;
  let scannedCount = 0;
  let foundResult = null;

  const abortSignal = { aborted: false };
  const outerSignal = options?.signal;
  if (outerSignal?.aborted) {
    abortSignal.aborted = true;
  }

  /**
   * 报告扫描进度。
   * @param {string} lastIp
   * @param {string} subnet
   */
  function reportProgress(lastIp, subnet) {
    if (typeof onProgress === 'function') {
      onProgress({
        subnet,
        current: scannedCount,
        total,
        lastIp
      });
    }
  }

  let nextIndex = 0;

  /**
   * 工作协程：从队列取 IP 探测，命中则中止其余任务。
   */
  async function worker() {
    while (!abortSignal.aborted && foundResult === null) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= total) {
        return;
      }
      const ip = ips[index];
      const subnetParts = ip.split('.');
      const subnet =
        subnetParts.length >= 3 ? `${subnetParts[0]}.${subnetParts[1]}.${subnetParts[2]}` : '';

      const probeResult = await probeGvServerForScan(ip, { signal: abortSignal });
      scannedCount += 1;
      reportProgress(ip, subnet);

      if (probeResult.ok && foundResult === null) {
        foundResult = probeResult;
        abortSignal.aborted = true;
        return;
      }
    }
  }

  const workerCount = Math.min(SCAN_CONCURRENCY, total || 1);
  const workers = [];
  for (let workerIndex = 0; workerIndex < workerCount; workerIndex += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  if (foundResult && foundResult.ok) {
    const host = `${foundResult.ip}:${foundResult.port}`;
    const rootUrl = buildRootUrlFromHost(host);
    return {
      found: true,
      ip: foundResult.ip,
      host,
      rootUrl,
      subnets,
      scannedCount
    };
  }

  return {
    found: false,
    ip: '',
    host: '',
    rootUrl: '',
    subnets,
    scannedCount
  };
}

module.exports = {
  GV_SERVER_PORT,
  GV_SITE_CONFIG_PROBE_PATH,
  GV_SERVER_TIME_PROBE_PATH,
  buildRootUrlFromHost,
  collectIpv4SubnetPrefixes,
  probeServerAtIp,
  scanSubnetForGvServer
};