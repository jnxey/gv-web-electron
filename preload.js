const { contextBridge, ipcRenderer } = require('electron');

// 安全地暴露功能到渲染进程
contextBridge.exposeInMainWorld('electron', {
  // 获取版本信息
  getVersion: () => console.log('Hello from Electron!'),
  // 获取Mac地址
  getMacAddress: () => {
    return ipcRenderer.invoke('get-mac-address');
  },
  // 获取IP地址
  getIPAddress: () => {
    return ipcRenderer.invoke('get-ip-address');
  },
  // 获取设备基础信息
  getDevice: () => {
    return ipcRenderer.invoke('get-device-info');
  },
  // 获取屏幕大小
  getScreenSize: () => {
    return ipcRenderer.invoke('get-screen-size');
  },
  // 获取本地配置
  getLocalConfig: () => {
    return ipcRenderer.invoke('get-local-config');
  },
  // 设置本地配置
  setLocalConfig: (options) => {
    return ipcRenderer.invoke('set-local-config', options);
  },
  // 扫描本网段 8000 端口上的 gv 服务
  scanGvServer: () => {
    return ipcRenderer.invoke('scan-gv-server');
  },
  // 订阅扫描进度（返回取消监听函数）
  onScanGvServerProgress: (callback) => {
    const listener = (_event, payload) => {
      if (typeof callback === 'function') {
        callback(payload);
      }
    };
    ipcRenderer.on('scan-gv-server-progress', listener);
    return () => {
      ipcRenderer.removeListener('scan-gv-server-progress', listener);
    };
  },
  // 校验 host 是否为 gv 服务（手动输入）
  probeGvServerHost: (host) => {
    return ipcRenderer.invoke('probe-gv-server-host', host);
  },
  // 写入 root_url 并加载 SPA
  enterRootUrl: (options) => {
    return ipcRenderer.invoke('enter-root-url', options);
  },
  // 退出应用
  appQuit() {
    return ipcRenderer.invoke('app-quit');
  },
  // 获取打印机
  getPrinters: async (content) => {
    return ipcRenderer.invoke('get-printers', content);
  },
  // 打印html
  printHtml: async (options) => {
    return ipcRenderer.invoke('print-html', options);
  },
  // KP-80A 热敏打印机缺纸检测（autoreplyprint SDK / legacy COM）
  queryThermalPrinterPaperStatus: async () => {
    return ipcRenderer.invoke('query-thermal-printer-paper-status');
  },
  // autoreplyprint SDK 端口列表
  getAutoreplyprintPorts: async () => {
    return ipcRenderer.invoke('get-autoreplyprint-ports');
  },
  // autoreplyprint SDK 指定端口缺纸检测（配置页测试）
  queryAutoreplyprintPaperStatus: async (options) => {
    return ipcRenderer.invoke('query-autoreplyprint-paper-status', options ?? {});
  },
  // autoreplyprint SDK 打印后校验
  verifyAutoreplyprintPrintJob: async () => {
    return ipcRenderer.invoke('verify-autoreplyprint-print-job');
  },
  // 获取本机串口列表
  getSerialPorts: async () => {
    return ipcRenderer.invoke('get-serial-ports');
  },
  // TX 扫码 SDK：查询桥接状态（DLL / initialized / decoding / connected）
  getTxScannerStatus: async (options) => {
    return ipcRenderer.invoke('tx-scanner-get-status', options ?? {});
  },
  // TX 扫码 SDK：初始化并启动解码（可传 triggerMode、saveTriggerMode）
  startTxScanner: async (options) => {
    return ipcRenderer.invoke('tx-scanner-start', options ?? {});
  },
  // TX 扫码 SDK：停止解码（保留 init，可再次 start）
  stopTxScanner: async () => {
    return ipcRenderer.invoke('tx-scanner-stop');
  },
  // TX 扫码 SDK：完整释放 SDK 与 koffi 回调
  deinitTxScanner: async () => {
    return ipcRenderer.invoke('tx-scanner-deinit');
  },
  // TX 扫码 SDK：订阅扫码结果（主进程 push），返回取消订阅函数
  onTxScannerDecode: (callback) => {
    // Step ①：校验 callback 为函数
    if (typeof callback !== 'function') return () => {};
    const channel = 'tx-scanner-decode';
    const listener = (_event, payload) => callback(payload);
    // Step ②：注册 ipcRenderer 监听
    ipcRenderer.on(channel, listener);
    // Step ③：返回 removeListener 供组件卸载时取消订阅
    return () => ipcRenderer.removeListener(channel, listener);
  },
  // TX 扫码 SDK：订阅 USB 连接/断开状态，返回取消订阅函数
  onTxScannerCommState: (callback) => {
    // Step ①：校验 callback 为函数
    if (typeof callback !== 'function') return () => {};
    const channel = 'tx-scanner-comm-state';
    const listener = (_event, payload) => callback(payload);
    // Step ②：注册 ipcRenderer 监听
    ipcRenderer.on(channel, listener);
    // Step ③：返回 removeListener 供组件卸载时取消订阅
    return () => ipcRenderer.removeListener(channel, listener);
  },
  // 获取是否是全屏
  getFullscreen: async () => {
    return ipcRenderer.invoke('get-fullscreen');
  },
  // 设置全屏与否
  setFullscreen: async (options) => {
    return ipcRenderer.invoke('set-fullscreen', options);
  },
  // 离线页重试：再次加载 config.root_url
  retryRootUrl: () => {
    return ipcRenderer.invoke('retry-root-url');
  },
  // 离线页：打开服务地址配置页
  openRootUrlSetup: () => {
    return ipcRenderer.invoke('open-root-url-setup');
  },
  // 设置桌面快捷方式图标（传入可访问的 .ico 地址）
  setShortcutIcon: (imageUrl) => {
    return ipcRenderer.invoke('set-shortcut-icon', imageUrl);
  },
  // 修改桌面快捷方式名称
  setShortcutName: (name) => {
    return ipcRenderer.invoke('set-shortcut-name', name);
  }
});
