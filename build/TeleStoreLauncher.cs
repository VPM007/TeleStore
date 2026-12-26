using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("TeleStore")]
[assembly: AssemblyDescription("TeleStore — Fast, Lightweight & Secure Telegram Cloud Drive")]
[assembly: AssemblyVersion("2.9.3.0")]
[assembly: AssemblyFileVersion("2.9.3.0")]

namespace TeleStore
{
    static class Program
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern uint SetThreadExecutionState(uint esFlags);
        private const uint ES_CONTINUOUS = 0x80000000;
        private const uint ES_SYSTEM_REQUIRED = 0x00000001;

        private static Mutex _mutex;
        private static NotifyIcon _tray;
        private static Process _nodeProc;
        private static string _appDir;
        private static string _dataDir;
        private static string _runtimeFile;
        private static volatile bool _running = true;
        private static bool _sleepLocked = false;
        private const string APP_VERSION = "2.9.3";

        [STAThread]
        static void Main(string[] args)
        {
            bool hidden = false;
            foreach (string a in args)
                if (a.Equals("--hidden", StringComparison.OrdinalIgnoreCase) || a.Equals("--oculto", StringComparison.OrdinalIgnoreCase))
                    hidden = true;

            _dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "TeleStore", "data");
            _runtimeFile = Path.Combine(_dataDir, "runtime.json");
            _appDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TeleStore", "app", "v" + APP_VERSION);

            bool isNew;
            _mutex = new Mutex(true, "Global\\TeleStoreSingleInstanceMutex", out isNew);
            if (!isNew)
            {
                if (!hidden)
                {
                    MessageBox.Show(
                        "TeleStore is already running!\n\nLook for the TeleStore icon in your Windows System Tray (bottom-right taskbar) or check your open TeleStore window.",
                        "TeleStore Already Running",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information
                    );
                }
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            try
            {
                EnsureExtracted();
                KillOldVersionDaemons();
                RegisterAutoStart();
                StartDaemon();
                StartSleepGuardLoop();
            }
            catch (Exception ex)
            {
                MessageBox.Show("TeleStore failed to start:\n" + ex.Message, "TeleStore Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            SetupTray();
            if (!hidden)
            {
                ThreadPool.QueueUserWorkItem(_ =>
                {
                    WaitForDaemon(15);
                    OpenUI();
                });
            }

            Application.ApplicationExit += (s, e) => Cleanup();
            Application.Run();
        }

        private static void EnsureExtracted()
        {
            string marker = Path.Combine(_appDir, ".extracted");
            if (File.Exists(marker) && File.Exists(Path.Combine(_appDir, "server.js")))
                return;

            string exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
            string payloadZip = Path.Combine(Path.GetTempPath(), "telestore-payload-" + Guid.NewGuid().ToString("N") + ".zip");

            using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
            {
                if (stream == null)
                    throw new Exception("Embedded application payload is missing.");
                using (FileStream fs = File.Create(payloadZip))
                    stream.CopyTo(fs);
            }

            try
            {
                if (Directory.Exists(_appDir))
                {
                    try { Directory.Delete(_appDir, true); } catch { }
                }
                Directory.CreateDirectory(_appDir);
                ZipFile.ExtractToDirectory(payloadZip, _appDir);
                File.WriteAllText(marker, DateTime.UtcNow.ToString("o"));
            }
            finally
            {
                try { File.Delete(payloadZip); } catch { }
            }
        }

        private static string FindNodeExe()
        {
            string bundled = Path.Combine(_appDir, "node.exe");
            if (File.Exists(bundled)) return bundled;
            return "node.exe";
        }

        private static void StartDaemon()
        {
            if (IsDaemonAlive()) return;
            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = FindNodeExe(),
                Arguments = "\"" + Path.Combine(_appDir, "server.js") + "\"",
                WorkingDirectory = _appDir,
                CreateNoWindow = true,
                UseShellExecute = false,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            psi.EnvironmentVariables["TELESTORE_EXE_PATH"] = Assembly.GetExecutingAssembly().Location;
            _nodeProc = Process.Start(psi);
        }

        private static void StopDaemon()
        {
            try
            {
                if (_nodeProc != null && !_nodeProc.HasExited)
                {
                    _nodeProc.Kill();
                    _nodeProc.WaitForExit(2000);
                }
            }
            catch { }
            _nodeProc = null;

            try
            {
                foreach (Process p in Process.GetProcessesByName("rclone"))
                {
                    try { p.Kill(); } catch { }
                }
            }
            catch { }
        }

        private static string ReadJsonField(string path, string field)
        {
            try
            {
                if (!File.Exists(path)) return null;
                string txt = File.ReadAllText(path);
                string key = "\"" + field + "\"";
                int i = txt.IndexOf(key, StringComparison.OrdinalIgnoreCase);
                if (i < 0) return null;
                i = txt.IndexOf(':', i + key.Length);
                if (i < 0) return null;
                i++;
                while (i < txt.Length && char.IsWhiteSpace(txt[i])) i++;
                if (i >= txt.Length) return null;
                if (txt[i] == '"')
                {
                    int j = txt.IndexOf('"', i + 1);
                    if (j > i) return txt.Substring(i + 1, j - i - 1);
                }
                else
                {
                    int j = i;
                    while (j < txt.Length && (char.IsDigit(txt[j]))) j++;
                    return txt.Substring(i, j - i);
                }
            }
            catch { }
            return null;
        }

        private static bool IsDaemonAlive()
        {
            string port = ReadJsonField(_runtimeFile, "port");
            if (string.IsNullOrEmpty(port)) return false;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/health");
                req.Timeout = 1200;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    return resp.StatusCode == HttpStatusCode.OK;
            }
            catch { return false; }
        }

        private static void WaitForDaemon(int maxSeconds)
        {
            for (int i = 0; i < maxSeconds * 4; i++)
            {
                if (IsDaemonAlive()) return;
                Thread.Sleep(250);
            }
        }

        private static void CallApiPost(string endpoint)
        {
            try
            {
                string port = ReadJsonField(_runtimeFile, "port");
                string launchUrl = ReadJsonField(_runtimeFile, "launchUrl");
                if (string.IsNullOrEmpty(port) || string.IsNullOrEmpty(launchUrl)) return;
                int tIdx = launchUrl.IndexOf("token=");
                if (tIdx < 0) return;
                string token = launchUrl.Substring(tIdx + 6);

                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + endpoint);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Headers["Authorization"] = "Bearer " + token;
                req.ContentLength = 2;
                req.Timeout = 15000;
                using (StreamWriter sw = new StreamWriter(req.GetRequestStream()))
                    sw.Write("{}");
                using (req.GetResponse()) { }
            }
            catch { }
        }

        private static void OpenUI()
        {
            string url = ReadJsonField(_runtimeFile, "launchUrl");
            if (string.IsNullOrEmpty(url))
            {
                WaitForDaemon(10);
                url = ReadJsonField(_runtimeFile, "launchUrl");
            }
            if (string.IsNullOrEmpty(url)) return;

            string[] browsers = new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
            };
            foreach (string b in browsers)
            {
                if (File.Exists(b))
                {
                    Process.Start(b, "--app=\"" + url + "\"");
                    return;
                }
            }
            Process.Start(url);
        }

        private static void RegisterAutoStart()
        {
            try
            {
                string exePath = Assembly.GetExecutingAssembly().Location;
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true))
                {
                    if (key != null) key.SetValue("TeleStore", "\"" + exePath + "\" --hidden");
                }
            }
            catch { }
        }

        private static void SetupTray()
        {
            Icon appIcon = SystemIcons.Application;
            try
            {
                Icon extracted = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location);
                if (extracted != null) appIcon = extracted;
            }
            catch { }

            _tray = new NotifyIcon
            {
                Icon = appIcon,
                Text = "TeleStore — Telegram Cloud Drive",
                Visible = true
            };

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add("Open TeleStore", null, (s, e) => OpenUI());
            menu.Items.Add("Mount Drive (T:)", null, (s, e) => ThreadPool.QueueUserWorkItem(_ => CallApiPost("/api/drive/mount")));
            menu.Items.Add("Open Drive (T:\\)", null, (s, e) => { try { Process.Start("explorer.exe", "T:\\"); } catch { } });
            menu.Items.Add("Unmount Drive", null, (s, e) => ThreadPool.QueueUserWorkItem(_ => CallApiPost("/api/drive/unmount")));
            menu.Items.Add("-");
            menu.Items.Add("Restart Engine", null, (s, e) => { StopDaemon(); Thread.Sleep(400); StartDaemon(); });
            menu.Items.Add("Quit TeleStore", null, (s, e) => { _tray.Visible = false; StopDaemon(); Application.Exit(); });

            _tray.ContextMenuStrip = menu;
            _tray.DoubleClick += (s, e) => OpenUI();
        }

        private static void KillOldVersionDaemons()
        {
            try
            {
                string currentPidStr = ReadJsonField(_runtimeFile, "pid");
                int oldPid;
                if (int.TryParse(currentPidStr, out oldPid) && oldPid > 0)
                {
                    try
                    {
                        Process p = Process.GetProcessById(oldPid);
                        if (p.ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase))
                        {
                            p.Kill();
                            p.WaitForExit(1500);
                        }
                    }
                    catch { }
                }
            }
            catch { }
        }

        private static void StartSleepGuardLoop()
        {
            Thread t = new Thread(() =>
            {
                while (_running)
                {
                    try
                    {
                        bool busy = HasActiveTransfers();
                        if (busy && !_sleepLocked)
                        {
                            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                            _sleepLocked = true;
                        }
                        else if (!busy && _sleepLocked)
                        {
                            SetThreadExecutionState(ES_CONTINUOUS);
                            _sleepLocked = false;
                        }
                    }
                    catch { }
                    Thread.Sleep(10000);
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        private static bool HasActiveTransfers()
        {
            try
            {
                string port = ReadJsonField(_runtimeFile, "port");
                string launchUrl = ReadJsonField(_runtimeFile, "launchUrl");
                if (string.IsNullOrEmpty(port) || string.IsNullOrEmpty(launchUrl)) return false;
                int tIdx = launchUrl.IndexOf("token=");
                if (tIdx < 0) return false;
                string token = launchUrl.Substring(tIdx + 6);
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/state");
                req.Headers["Authorization"] = "Bearer " + token;
                req.Timeout = 2000;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(resp.GetResponseStream()))
                {
                    string json = sr.ReadToEnd();
                    return json.Contains("\"transfers\":[{");
                }
            }
            catch { return false; }
        }

        private static void Cleanup()
        {
            _running = false;
            try { SetThreadExecutionState(ES_CONTINUOUS); } catch { }
            try { if (_tray != null) { _tray.Visible = false; _tray.Dispose(); } } catch { }
            try { if (_mutex != null) _mutex.ReleaseMutex(); } catch { }
        }
    }
}
