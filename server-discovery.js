const os = require('os');
const http = require('http');
const https = require('https');

/** gv-admin 默认服务端口 */
const GV_SERVER_PORT = 8000;

/** 站点配置探测路径（须与 Public 单查接口一致） */
const GV_SITE_CONFIG_PROBE_PATH = '/api/v1/system-config/find-one/site_config';

/** 单 IP 探测超时（毫秒） */
const PROBE_TIMEOUT_MS = 2500;

/** 网段扫描并发上限 */
const SCAN_CONCURRENCY = 28;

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
      if (info.family !== 'IPv4' || info.internal) {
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
 * 判断 HTTP 响应体是否为 site_config 单查结果。
 * @param {string} bodyText
 * @returns {boolean}
 */
function isSiteConfigProbeBody(bodyText) {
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
  if (parsed.field === 'site_config') {
    return true;
  }
  if (parsed.data && typeof parsed.data === 'object' && parsed.data.field === 'site_config') {
    return true;
  }
  return false;
}

/**
 * 对指定 URL 发起 GET 探测。
 * @param {string} url
 * @param {boolean} useHttps
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function probeUrl(url, useHttps, timeoutMs) {
  return new Promise((resolve) => {
    const lib = useHttps ? https : http;
    const requestOptions = useHttps ? { rejectUnauthorized: false } : {};
    const request = lib.get(url, requestOptions, (response) => {
      const statusCode = response.statusCode;
      const chunks = [];
      response.on('data', (chunk) => {
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (statusCode < 200 || statusCode >= 300) {
          resolve(false);
          return;
        }
        const bodyText = Buffer.concat(chunks).toString('utf8');
        resolve(isSiteConfigProbeBody(bodyText));
      });
      response.on('error', () => {
        resolve(false);
      });
    });
    request.on('error', () => {
      resolve(false);
    });
    request.setTimeout(timeoutMs, () => {
      request.destroy();
      resolve(false);
    });
  });
}

/**
 * 探测单个 IP 的 8000 端口是否为 gv 服务（仅 HTTPS，与 root_url 协议一致）。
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

  const pathQuery = GV_SITE_CONFIG_PROBE_PATH;
  const httpsUrl = `https://${ip}:${port}${pathQuery}`;

  const httpsOk = await probeUrl(httpsUrl, true, timeoutMs);
  if (signal?.aborted) {
    return { ok: false, ip, port, scheme: '' };
  }
  if (httpsOk) {
    return { ok: true, ip, port, scheme: 'https' };
  }

  return { ok: false, ip, port, scheme: '' };
}

/**
 * 有限并发按序扫描，返回首个命中 IP。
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

      const probeResult = await probeServerAtIp(ip, { signal: abortSignal });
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
  buildRootUrlFromHost,
  collectIpv4SubnetPrefixes,
  probeServerAtIp,
  scanSubnetForGvServer
};