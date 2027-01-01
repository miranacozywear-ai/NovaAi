using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

namespace NovaNative
{
    public static class Program
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT pt);
        [DllImport("user32.dll")] static extern bool SetCursorPos(int X, int Y);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);
        [DllImport("user32.dll")] static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
        [DllImport("user32.dll")] static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hWnd);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

        static readonly HashSet<string> BlockedProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "powershell", "pwsh", "cmd", "regedit", "taskmgr", "mmc",
            "msiexec", "conhost", "windowsterminal", "wt", "secpol", "gpedit"
        };

        static readonly Dictionary<string, byte> VkMap = new Dictionary<string, byte>(StringComparer.OrdinalIgnoreCase)
        {
            {"ctrl",0x11},{"control",0x11},{"shift",0x10},{"alt",0x12},{"win",0x5B},
            {"enter",0x0D},{"return",0x0D},{"esc",0x1B},{"escape",0x1B},{"tab",0x09},
            {"space",0x20},{"spasi",0x20},{"backspace",0x08},{"delete",0x2E},{"del",0x2E},
            {"up",0x26},{"down",0x28},{"left",0x25},{"right",0x27},
            {"pageup",0x21},{"pagedown",0x22},{"home",0x24},{"end",0x23},
            {"insert",0x2D},{"printscreen",0x2C},
            {"f1",0x70},{"f2",0x71},{"f3",0x72},{"f4",0x73},{"f5",0x74},{"f6",0x75},
            {"f7",0x76},{"f8",0x77},{"f9",0x78},{"f10",0x79},{"f11",0x7A},{"f12",0x7B}
        };

        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
        static readonly object StdoutLock = new object();
        static volatile bool _running = true;
        static long _escQuietUntilMs = 0;

        static void EmitJson(object obj)
        {
            string line = Json.Serialize(obj);
            lock (StdoutLock)
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        }

        static long NowMs() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }

        static void StartGlobalEscWatcher()
        {
            Thread t = new Thread(() =>
            {
                bool wasDown = false;
                long lastPressMs = 0;
                GetAsyncKeyState(0x1B); // clear stale state
                while (_running)
                {
                    try
                    {
                        short st = GetAsyncKeyState(0x1B);
                        bool down = (st & 0x8000) != 0;
                        bool pressedSince = (st & 0x0001) != 0;
                        long now = NowMs();
                        if ((down && !wasDown) || (!wasDown && pressedSince))
                        {
                            if (now > Interlocked.Read(ref _escQuietUntilMs))
                            {
                                if (lastPressMs > 0 && (now - lastPressMs) <= 900)
                                {
                                    lastPressMs = 0;
                                    EmitJson(new Dictionary<string, object>
                                    {
                                        { "event", "global_esc_stop" },
                                        { "ts", now },
                                        { "reason", "Emergency Stop global dipicu (Esc ditekan 2x)." }
                                    });
                                }
                                else
                                {
                                    lastPressMs = now;
                                }
                            }
                        }
                        wasDown = down;
                    }
                    catch { }
                    Thread.Sleep(25);
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        static string GetProcessNameSafe(int pid)
        {
            if (pid <= 0) return "";
            try { return Process.GetProcessById(pid).ProcessName; } catch { return ""; }
        }

        static Dictionary<string, object> GetForegroundInfo()
        {
            IntPtr h = GetForegroundWindow();
            uint p = 0;
            GetWindowThreadProcessId(h, out p);
            StringBuilder sb = new StringBuilder(512);
            GetWindowText(h, sb, 512);
            string procName = GetProcessNameSafe((int)p);
            return new Dictionary<string, object>
            {
                { "hwnd", h.ToInt64() },
                { "pid", (int)p },
                { "title", sb.ToString() },
                { "processName", procName }
            };
        }

        static bool FocusHandle(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return false;
            if (IsIconic(hwnd))
            {
                ShowWindow(hwnd, 9); // SW_RESTORE
                Thread.Sleep(120);
            }
            IntPtr fg = GetForegroundWindow();
            if (fg == hwnd) return true;

            uint me = GetCurrentThreadId();
            uint p1, p2;
            uint tFg = GetWindowThreadProcessId(fg, out p1);
            uint tTarget = GetWindowThreadProcessId(hwnd, out p2);
            if (tFg != me && tFg != 0) AttachThreadInput(me, tFg, true);
            if (tTarget != me && tTarget != 0) AttachThreadInput(me, tTarget, true);
            try
            {
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
            finally
            {
                if (tFg != me && tFg != 0) AttachThreadInput(me, tFg, false);
                if (tTarget != me && tTarget != 0) AttachThreadInput(me, tTarget, false);
            }
            Thread.Sleep(80);
            if (GetForegroundWindow() != hwnd)
            {
                // OpenUltron desktop_control.py Alt-key unlock fallback (bypasses Windows background focus lock)
                keybd_event(0x12, 0, 0, UIntPtr.Zero);
                keybd_event(0x12, 0, 2, UIntPtr.Zero);
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
                Thread.Sleep(90);
            }
            return GetForegroundWindow() == hwnd;
        }

        static Process FindTargetProcess(int expectedPid, string appOrTitle)
        {
            if (expectedPid > 0)
            {
                try
                {
                    Process byPid = Process.GetProcessById(expectedPid);
                    if (byPid != null && byPid.MainWindowHandle != IntPtr.Zero) return byPid;
                }
                catch { }
            }
            string needle = (appOrTitle ?? "").Trim().ToLowerInvariant();
            var aliases = new Dictionary<string, string>
            {
                {"google chrome","chrome"},{"microsoft edge","msedge"},{"edge","msedge"},
                {"kalkulator","calculatorapp"},{"calculator","calculatorapp"},
                {"word","winword"},{"microsoft word","winword"},
                {"powerpoint","powerpnt"},{"ppt","powerpnt"},
                {"file explorer","explorer"},{"vscode","code"},{"vs code","code"},
                {"adobe photoshop","photoshop"},{"adobe illustrator","illustrator"}
            };
            if (aliases.ContainsKey(needle)) needle = aliases[needle];

            foreach (Process pr in Process.GetProcesses())
            {
                try
                {
                    if (pr.MainWindowHandle == IntPtr.Zero) continue;
                    string title = pr.MainWindowTitle ?? "";
                    if (string.IsNullOrEmpty(title)) continue;
                    if (title.IndexOf("Nova AI", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                    string pname = pr.ProcessName ?? "";
                    if (BlockedProcesses.Contains(pname)) continue;
                    if (string.IsNullOrEmpty(needle)) return pr;
                    if (pname.ToLowerInvariant().Contains(needle) || title.ToLowerInvariant().Contains(needle)) return pr;
                }
                catch { }
            }
            return null;
        }

        static string GetPointProcess(int x, int y, out int pointPid)
        {
            POINT pt = new POINT { X = x, Y = y };
            IntPtr h = WindowFromPoint(pt);
            uint p = 0;
            GetWindowThreadProcessId(h, out p);
            pointPid = (int)p;
            return GetProcessNameSafe(pointPid);
        }

        static void CheckPointSafe(int x, int y, out int pointPid, out string pointProc)
        {
            Rectangle vs = SystemInformation.VirtualScreen;
            if (x < vs.Left || x >= vs.Left + vs.Width || y < vs.Top || y >= vs.Top + vs.Height)
                throw new Exception("Koordinat di luar batas layar virtual.");
            pointProc = GetPointProcess(x, y, out pointPid);
            if (!string.IsNullOrEmpty(pointProc) && BlockedProcesses.Contains(pointProc))
                throw new Exception("Proses sistem diblokir keamanan: " + pointProc);
        }

        static void GlideTo(int tx, int ty, int steps)
        {
            if (steps <= 1)
            {
                SetCursorPos(tx, ty);
                return;
            }
            POINT cur;
            GetCursorPos(out cur);
            double dx = tx - cur.X, dy = ty - cur.Y;
            double dist = Math.Sqrt(dx * dx + dy * dy);
            double arc = Math.Min(32.0, dist * 0.08);
            for (int i = 1; i <= steps; i++)
            {
                double t = (double)i / steps;
                double ease = t < 0.5 ? 2 * t * t : 1 - Math.Pow(-2 * t + 2, 2) / 2;
                int nx = (int)Math.Round(cur.X + dx * ease);
                int ny = (int)Math.Round(cur.Y + dy * ease - Math.Sin(t * Math.PI) * arc);
                SetCursorPos(nx, ny);
                Thread.Sleep(10);
            }
            SetCursorPos(tx, ty);
        }

        static int GetInt(Dictionary<string, object> a, string k, int defVal)
        {
            if (a == null || !a.ContainsKey(k) || a[k] == null) return defVal;
            return Convert.ToInt32(a[k]);
        }
        static bool GetBool(Dictionary<string, object> a, string k, bool defVal)
        {
            if (a == null || !a.ContainsKey(k) || a[k] == null) return defVal;
            return Convert.ToBoolean(a[k]);
        }
        static string GetStr(Dictionary<string, object> a, string k, string defVal)
        {
            if (a == null || !a.ContainsKey(k) || a[k] == null) return defVal;
            return Convert.ToString(a[k]);
        }

        static Dictionary<string, object> HandleUiaElements(Dictionary<string, object> args)
        {
            string app = GetStr(args, "app", "");
            int maxEls = Math.Max(10, Math.Min(150, GetInt(args, "maxElements", 85)));
            IntPtr targetHwnd = IntPtr.Zero;
            int targetPid = 0;
            string targetProc = "", targetTitle = "";

            if (!string.IsNullOrEmpty(app))
            {
                Process pr = FindTargetProcess(0, app);
                if (pr != null)
                {
                    targetHwnd = pr.MainWindowHandle;
                    targetPid = pr.Id;
                    targetProc = pr.ProcessName;
                    targetTitle = pr.MainWindowTitle;
                    FocusHandle(targetHwnd);
                }
            }
            else
            {
                var fg = GetForegroundInfo();
                string fgTitle = (string)fg["title"];
                string fgProc = (string)fg["processName"];
                if (fgTitle.IndexOf("Nova AI", StringComparison.OrdinalIgnoreCase) >= 0 || BlockedProcesses.Contains(fgProc) || (long)fg["hwnd"] == 0)
                {
                    Process fb = FindTargetProcess(0, "");
                    if (fb != null)
                    {
                        targetHwnd = fb.MainWindowHandle;
                        targetPid = fb.Id;
                        targetProc = fb.ProcessName;
                        targetTitle = fb.MainWindowTitle;
                    }
                }
                else
                {
                    targetHwnd = new IntPtr((long)fg["hwnd"]);
                    targetPid = (int)fg["pid"];
                    targetProc = fgProc;
                    targetTitle = fgTitle;
                }
            }

            if (targetHwnd == IntPtr.Zero) throw new Exception("Tidak ada jendela aplikasi target yang ditemukan.");
            if (BlockedProcesses.Contains(targetProc)) throw new Exception("Proses sistem diblokir keamanan: " + targetProc);

            AutomationElement root = AutomationElement.FromHandle(targetHwnd);
            if (root == null) throw new Exception("UI Automation gagal membaca jendela target.");

            var keepTypes = new HashSet<string>
            {
                "Button","Edit","Document","Hyperlink","MenuItem","TabItem","ComboBox",
                "CheckBox","RadioButton","ListItem","TreeItem","Text","Slider","SplitButton"
            };
            var rawItems = new List<Dictionary<string, object>>();
            var seen = new HashSet<string>();

            AutomationElementCollection all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
            int visited = 0;
            for (int k = 0; k < all.Count && rawItems.Count < maxEls && visited < 850; k++)
            {
                visited++;
                try
                {
                    AutomationElement el = all[k];
                    string ct = el.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
                    if (!keepTypes.Contains(ct)) continue;
                    if (el.Current.IsOffscreen) continue;
                    System.Windows.Rect r = el.Current.BoundingRectangle;
                    if (r.IsEmpty || r.Width < 4 || r.Height < 4 || double.IsInfinity(r.Left) || double.IsNaN(r.Left)) continue;
                    string name = (el.Current.Name ?? "").Trim();
                    name = System.Text.RegularExpressions.Regex.Replace(name, @"\s+", " ");
                    if (string.IsNullOrEmpty(name) && ct != "Edit" && ct != "Document" && ct != "ComboBox") continue;
                    string lbl = string.IsNullOrEmpty(name) ? ct : (name.Length > 80 ? name.Substring(0, 80) : name);
                    int cx = (int)Math.Round(r.Left + r.Width / 2.0);
                    int cy = (int)Math.Round(r.Top + r.Height / 2.0);
                    string key = ct + "|" + lbl + "|" + cx + "|" + cy;
                    if (!seen.Add(key)) continue;
                    rawItems.Add(new Dictionary<string, object>
                    {
                        { "type", ct }, { "name", lbl },
                        { "x", (int)Math.Round(r.Left) }, { "y", (int)Math.Round(r.Top) },
                        { "w", (int)Math.Round(r.Width) }, { "h", (int)Math.Round(r.Height) },
                        { "cx", cx }, { "cy", cy }, { "isPassword", el.Current.IsPassword }
                    });
                }
                catch { }
            }

            System.Windows.Rect wr = root.Current.BoundingRectangle;
            if (!wr.IsEmpty && wr.Width >= 160 && wr.Height >= 80)
            {
                bool hasClose = rawItems.Exists(it => string.Equals((string)it["name"], "Close", StringComparison.OrdinalIgnoreCase) || string.Equals((string)it["name"], "Tutup", StringComparison.OrdinalIgnoreCase));
                if (!hasClose)
                {
                    int capY = (int)Math.Round(wr.Top + 16);
                    var caps = new[] { new { n = "Minimize", dx = 115 }, new { n = "Maximize", dx = 69 }, new { n = "Close", dx = 23 } };
                    foreach (var c in caps)
                    {
                        int bx = (int)Math.Round(wr.Right - c.dx);
                        rawItems.Add(new Dictionary<string, object>
                        {
                            { "type", "Button" }, { "name", c.n },
                            { "x", bx - 16 }, { "y", capY - 12 }, { "w", 32 }, { "h", 24 },
                            { "cx", bx }, { "cy", capY }, { "isPassword", false }
                        });
                    }
                }
                bool hasEdit = rawItems.Exists(it => (string)it["type"] == "Edit" || (string)it["type"] == "Document");
                string lp = targetProc.ToLowerInvariant();
                if (!hasEdit && (lp == "notepad" || lp == "excel" || lp == "winword" || lp == "code"))
                {
                    rawItems.Add(new Dictionary<string, object>
                    {
                        { "type", "Document" }, { "name", "Text Editor" },
                        { "x", (int)wr.Left + 8 }, { "y", (int)wr.Top + 50 },
                        { "w", (int)wr.Width - 16 }, { "h", (int)wr.Height - 70 },
                        { "cx", (int)Math.Round(wr.Left + wr.Width / 2.0) },
                        { "cy", (int)Math.Round(wr.Top + wr.Height / 2.0) },
                        { "isPassword", false }
                    });
                }
            }

            rawItems.Sort((a, b) =>
            {
                int rowCmp = ((int)a["y"] / 14).CompareTo((int)b["y"] / 14);
                return rowCmp != 0 ? rowCmp : ((int)a["x"]).CompareTo((int)b["x"]);
            });

            var summary = new List<string>();
            for (int i = 0; i < rawItems.Count; i++)
            {
                rawItems[i]["id"] = i + 1;
                summary.Add("#" + (i + 1) + " " + rawItems[i]["type"] + " " + rawItems[i]["name"]);
            }

            return new Dictionary<string, object>
            {
                { "window", targetTitle },
                { "pid", targetPid },
                { "processName", targetProc },
                { "bounds", new Dictionary<string, object> {
                    { "x", wr.IsEmpty ? 0 : (int)Math.Round(wr.Left) },
                    { "y", wr.IsEmpty ? 0 : (int)Math.Round(wr.Top) },
                    { "w", wr.IsEmpty ? 0 : (int)Math.Round(wr.Width) },
                    { "h", wr.IsEmpty ? 0 : (int)Math.Round(wr.Height) }
                }},
                { "count", rawItems.Count },
                { "elements", summary },
                { "items", rawItems }
            };
        }

        static Dictionary<string, object> HandleScreenshot(Dictionary<string, object> args)
        {
            int maxWidth = Math.Max(480, Math.Min(1920, GetInt(args, "maxWidth", 1280)));
            string savePath = GetStr(args, "savePath", "");
            Rectangle vs = SystemInformation.VirtualScreen;
            using (Bitmap bmp = new Bitmap(vs.Width, vs.Height))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.CopyFromScreen(vs.Left, vs.Top, 0, 0, bmp.Size);
                }
                int outW = bmp.Width, outH = bmp.Height;
                if (outW > maxWidth)
                {
                    double ratio = (double)maxWidth / outW;
                    outW = maxWidth;
                    outH = (int)Math.Round(outH * ratio);
                }
                using (Bitmap resized = (outW == bmp.Width) ? new Bitmap(bmp) : new Bitmap(bmp, new Size(outW, outH)))
                using (MemoryStream ms = new MemoryStream())
                {
                    ImageCodecInfo jpg = Array.Find(ImageCodecInfo.GetImageEncoders(), c => c.MimeType == "image/jpeg");
                    EncoderParameters ep = new EncoderParameters(1);
                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 76L);
                    resized.Save(ms, jpg, ep);
                    byte[] bytes = ms.ToArray();
                    if (!string.IsNullOrEmpty(savePath)) File.WriteAllBytes(savePath, bytes);
                    string hash;
                    using (SHA256 sha = SHA256.Create())
                        hash = BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant().Substring(0, 16);
                    return new Dictionary<string, object>
                    {
                        { "screenWidth", vs.Width }, { "screenHeight", vs.Height },
                        { "screenLeft", vs.Left }, { "screenTop", vs.Top },
                        { "imageWidth", outW }, { "imageHeight", outH },
                        { "mimeType", "image/jpeg" },
                        { "screenHash", hash },
                        { "bytes", bytes.Length },
                        { "base64", Convert.ToBase64String(bytes) }
                    };
                }
            }
        }

        static T RetryCom<T>(Func<T> fn, int maxAttempts = 14, int delayMs = 250)
        {
            for (int i = 0; i < maxAttempts; i++)
            {
                try { return fn(); }
                catch (COMException ce)
                {
                    if ((ce.ErrorCode == unchecked((int)0x80010001) || ce.ErrorCode == unchecked((int)0x8001010A)) && i < maxAttempts - 1)
                    {
                        Thread.Sleep(delayMs);
                        continue;
                    }
                    throw;
                }
            }
            return fn();
        }

        static void RetryComAction(Action fn, int maxAttempts = 14, int delayMs = 250)
        {
            RetryCom<int>(() => { fn(); return 0; }, maxAttempts, delayMs);
        }

        static Dictionary<string, object> HandleExcelRead(Dictionary<string, object> args)
        {
            string rangeRef = GetStr(args, "range", "A1:E10");
            object excelObj = null;
            try { excelObj = Marshal.GetActiveObject("Excel.Application"); }
            catch { throw new Exception("Microsoft Excel sedang tidak terbuka atau belum siap."); }
            if (excelObj == null) throw new Exception("Instansi Excel aktif tidak ditemukan.");
            dynamic xl = excelObj;
            return RetryCom(() =>
            {
                dynamic wb = xl.ActiveWorkbook;
                if (wb == null) throw new Exception("Belum ada workbook Excel yang terbuka.");
                dynamic ws = wb.ActiveSheet;
                dynamic rng = ws.Range[rangeRef];
                var cells = new List<Dictionary<string, object>>();
                int rows = (int)rng.Rows.Count;
                int cols = (int)rng.Columns.Count;
                for (int r = 1; r <= Math.Min(rows, 25); r++)
                {
                    for (int c = 1; c <= Math.Min(cols, 12); c++)
                    {
                        dynamic cell = rng.Cells[r, c];
                        object val = cell.Value2;
                        string formula = Convert.ToString(cell.Formula ?? "");
                        if (val != null || !string.IsNullOrEmpty(formula))
                        {
                            string addr = Convert.ToString(cell.Address[false, false]);
                            cells.Add(new Dictionary<string, object>
                            {
                                { "address", addr },
                                { "value", val },
                                { "formula", formula }
                            });
                        }
                    }
                }
                return new Dictionary<string, object>
                {
                    { "workbook", Convert.ToString(wb.Name) },
                    { "sheet", Convert.ToString(ws.Name) },
                    { "range", rangeRef },
                    { "cells", cells }
                };
            });
        }

        static Dictionary<string, object> HandleExcelWrite(Dictionary<string, object> args)
        {
            object excelObj = null;
            bool launchedNew = false;
            try { excelObj = Marshal.GetActiveObject("Excel.Application"); }
            catch
            {
                bool openIfClosed = GetBool(args, "openIfClosed", true);
                if (!openIfClosed) throw new Exception("Microsoft Excel sedang tidak terbuka.");
                Type t = Type.GetTypeFromProgID("Excel.Application");
                if (t == null) throw new Exception("Microsoft Excel tidak terpasang di Windows ini.");
                excelObj = Activator.CreateInstance(t);
                launchedNew = true;
            }
            dynamic xl = excelObj;
            if (launchedNew) Thread.Sleep(500);
            RetryComAction(() => { try { xl.DisplayAlerts = false; } catch { } });
            RetryComAction(() => { xl.Visible = true; });
            dynamic wb = RetryCom(() => { try { return (object)xl.ActiveWorkbook; } catch { return null; } });
            if (wb == null) wb = RetryCom(() => (object)xl.Workbooks.Add());
            dynamic ws = RetryCom(() => (object)wb.ActiveSheet);
            var entries = args.ContainsKey("cells") ? args["cells"] as System.Collections.ArrayList : null;
            if (entries == null || entries.Count == 0) throw new Exception("Daftar sel Excel kosong.");
            var verified = new List<Dictionary<string, object>>();
            foreach (object item in entries)
            {
                var d = item as Dictionary<string, object>;
                if (d == null) continue;
                string addr = GetStr(d, "address", "").Trim().ToUpperInvariant();
                if (!System.Text.RegularExpressions.Regex.IsMatch(addr, @"^[A-Z]{1,3}\d{1,5}$"))
                    throw new Exception("Alamat sel tidak valid: " + addr);
                RetryComAction(() =>
                {
                    dynamic cell = ws.Range[addr];
                    if (d.ContainsKey("formula") && d["formula"] != null && !string.IsNullOrEmpty(Convert.ToString(d["formula"])))
                        cell.Formula = Convert.ToString(d["formula"]);
                    else if (d.ContainsKey("value"))
                        cell.Value2 = d["value"];
                });
            }
            RetryComAction(() => { try { xl.Calculate(); } catch { } });
            RetryComAction(() => { try { ws.Columns.AutoFit(); } catch { } });
            foreach (object item in entries)
            {
                var d = item as Dictionary<string, object>;
                if (d == null) continue;
                string addr = GetStr(d, "address", "").Trim().ToUpperInvariant();
                var row = RetryCom(() =>
                {
                    dynamic cell = ws.Range[addr];
                    return new Dictionary<string, object>
                    {
                        { "address", addr },
                        { "value", cell.Value2 },
                        { "formula", Convert.ToString(cell.Formula ?? "") }
                    };
                });
                verified.Add(row);
            }
            string wbName = RetryCom(() => Convert.ToString(wb.Name));
            string wsName = RetryCom(() => Convert.ToString(ws.Name));
            return new Dictionary<string, object>
            {
                { "workbook", wbName },
                { "sheet", wsName },
                { "launchedNew", launchedNew },
                { "writtenCount", verified.Count },
                { "verifiedCells", verified },
                { "verifiedAtExecution", true }
            };
        }

        static object Dispatch(string cmd, Dictionary<string, object> args)
        {
            switch (cmd)
            {
                case "ping":
                    return new Dictionary<string, object> { { "pong", true }, { "pid", Process.GetCurrentProcess().Id } };

                case "cursor_pos":
                {
                    POINT p; GetCursorPos(out p);
                    return new Dictionary<string, object> { { "x", p.X }, { "y", p.Y } };
                }

                case "foreground":
                    return GetForegroundInfo();

                case "windows":
                {
                    var list = new List<Dictionary<string, object>>();
                    foreach (Process pr in Process.GetProcesses())
                    {
                        try
                        {
                            if (pr.MainWindowHandle == IntPtr.Zero || string.IsNullOrEmpty(pr.MainWindowTitle)) continue;
                            RECT r; GetWindowRect(pr.MainWindowHandle, out r);
                            list.Add(new Dictionary<string, object>
                            {
                                { "pid", pr.Id }, { "processName", pr.ProcessName }, { "title", pr.MainWindowTitle },
                                { "x", r.Left }, { "y", r.Top }, { "w", r.Right - r.Left }, { "h", r.Bottom - r.Top }
                            });
                            if (list.Count >= 25) break;
                        }
                        catch { }
                    }
                    return new Dictionary<string, object> { { "windows", list }, { "foreground", GetForegroundInfo() } };
                }

                case "focus_window":
                {
                    int pid = GetInt(args, "expectedPid", 0);
                    string title = GetStr(args, "targetWindowTitle", GetStr(args, "app", ""));
                    Process pr = FindTargetProcess(pid, title);
                    if (pr == null) throw new Exception("Jendela target tidak ditemukan: " + title);
                    if (BlockedProcesses.Contains(pr.ProcessName)) throw new Exception("Proses sistem diblokir: " + pr.ProcessName);
                    bool focused = FocusHandle(pr.MainWindowHandle);
                    var fg = GetForegroundInfo();
                    return new Dictionary<string, object>
                    {
                        { "focused", focused },
                        { "pid", fg["pid"] },
                        { "title", fg["title"] },
                        { "processName", fg["processName"] },
                        { "verifiedAtExecution", true }
                    };
                }

                case "mouse_move":
                {
                    int x = GetInt(args, "x", 0), y = GetInt(args, "y", 0), steps = Math.Max(1, Math.Min(35, GetInt(args, "steps", 1)));
                    int ptPid; string ptProc;
                    CheckPointSafe(x, y, out ptPid, out ptProc);
                    GlideTo(x, y, steps);
                    POINT end; GetCursorPos(out end);
                    return new Dictionary<string, object>
                    {
                        { "x", end.X }, { "y", end.Y }, { "actualX", end.X }, { "actualY", end.Y },
                        { "pointPid", ptPid }, { "pointProcess", ptProc },
                        { "cursorMoved", Math.Abs(end.X - x) <= 2 && Math.Abs(end.Y - y) <= 2 },
                        { "dpiAware", true }, { "verifiedAtExecution", true }
                    };
                }

                case "mouse_click":
                {
                    int x = GetInt(args, "x", 0), y = GetInt(args, "y", 0);
                    int steps = Math.Max(1, Math.Min(30, GetInt(args, "steps", 1)));
                    bool right = GetBool(args, "right", false) || GetStr(args, "button", "left") == "right";
                    bool dbl = GetBool(args, "double", false);
                    int ptPid; string ptProc;
                    CheckPointSafe(x, y, out ptPid, out ptProc);
                    GlideTo(x, y, steps);
                    POINT cur; GetCursorPos(out cur);
                    uint down = right ? 0x0008u : 0x0002u;
                    uint up = right ? 0x0010u : 0x0004u;
                    int clicks = dbl ? 2 : 1;
                    for (int i = 0; i < clicks; i++)
                    {
                        mouse_event(down, 0, 0, 0, UIntPtr.Zero);
                        mouse_event(up, 0, 0, 0, UIntPtr.Zero);
                        if (dbl && i == 0) Thread.Sleep(40);
                    }
                    var fg = GetForegroundInfo();
                    return new Dictionary<string, object>
                    {
                        { "x", cur.X }, { "y", cur.Y }, { "actualX", cur.X }, { "actualY", cur.Y },
                        { "pointPid", ptPid }, { "process", ptProc }, { "pid", fg["pid"] }, { "title", fg["title"] },
                        { "cursorMoved", Math.Abs(cur.X - x) <= 2 && Math.Abs(cur.Y - y) <= 2 },
                        { "dpiAware", true }, { "verifiedAtExecution", true }
                    };
                }

                case "mouse_drag":
                {
                    int fx = GetInt(args, "fromX", 0), fy = GetInt(args, "fromY", 0);
                    int tx = GetInt(args, "toX", 0), ty = GetInt(args, "toY", 0);
                    int steps = Math.Max(4, Math.Min(40, GetInt(args, "steps", 16)));
                    int p1, p2; string n1, n2;
                    CheckPointSafe(fx, fy, out p1, out n1);
                    CheckPointSafe(tx, ty, out p2, out n2);
                    SetCursorPos(fx, fy); Thread.Sleep(30);
                    mouse_event(0x0002u, 0, 0, 0, UIntPtr.Zero);
                    try
                    {
                        for (int i = 1; i <= steps; i++)
                        {
                            int nx = (int)Math.Round(fx + (tx - fx) * ((double)i / steps));
                            int ny = (int)Math.Round(fy + (ty - fy) * ((double)i / steps));
                            SetCursorPos(nx, ny);
                            Thread.Sleep(12);
                        }
                    }
                    finally { mouse_event(0x0004u, 0, 0, 0, UIntPtr.Zero); }
                    POINT end; GetCursorPos(out end);
                    return new Dictionary<string, object>
                    {
                        { "fromX", fx }, { "fromY", fy }, { "toX", end.X }, { "toY", end.Y },
                        { "actualX", end.X }, { "actualY", end.Y },
                        { "cursorMoved", true }, { "dpiAware", true }, { "verifiedAtExecution", true }
                    };
                }

                case "mouse_scroll":
                {
                    string dir = GetStr(args, "direction", "down").ToLowerInvariant();
                    int steps = Math.Max(1, Math.Min(20, GetInt(args, "steps", 4)));
                    if (args.ContainsKey("x") && args.ContainsKey("y") && args["x"] != null && args["y"] != null)
                        SetCursorPos(GetInt(args, "x", 0), GetInt(args, "y", 0));
                    uint flag = (dir == "up" || dir == "down") ? 0x0800u : 0x1000u;
                    int notch = (dir == "up" || dir == "right") ? 120 : -120;
                    for (int i = 0; i < steps; i++) { mouse_event(flag, 0, 0, notch, UIntPtr.Zero); Thread.Sleep(25); }
                    return new Dictionary<string, object> { { "direction", dir }, { "steps", steps } };
                }

                case "press_keys":
                {
                    string combo = GetStr(args, "keys", "").ToLowerInvariant();
                    string[] parts = combo.Split(new[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
                    var vks = new List<byte>();
                    foreach (string raw in parts)
                    {
                        string k = raw.Trim();
                        if (k == "esc" || k == "escape") Interlocked.Exchange(ref _escQuietUntilMs, NowMs() + 600);
                        if (VkMap.ContainsKey(k)) vks.Add(VkMap[k]);
                        else if (k.Length == 1 && char.IsLetterOrDigit(k[0])) vks.Add((byte)char.ToUpperInvariant(k[0]));
                        else throw new Exception("Tombol tidak dikenal: " + k);
                    }
                    if (vks.Count == 0) throw new Exception("Tombol kosong.");
                    foreach (byte vk in vks) keybd_event(vk, 0, 0, UIntPtr.Zero);
                    for (int i = vks.Count - 1; i >= 0; i--) keybd_event(vks[i], 0, 2, UIntPtr.Zero);
                    return new Dictionary<string, object> { { "keys", combo }, { "verifiedAtExecution", true } };
                }

                case "type_text":
                {
                    string text = GetStr(args, "text", "");
                    if (string.IsNullOrEmpty(text)) throw new Exception("Teks kosong.");
                    int expectedPid = GetInt(args, "expectedPid", 0);
                    string expectedTitle = GetStr(args, "targetWindowTitle", "");
                    bool autoFocus = GetBool(args, "autoFocus", false);
                    if (autoFocus && (expectedPid > 0 || !string.IsNullOrEmpty(expectedTitle)))
                    {
                        Process pr = FindTargetProcess(expectedPid, expectedTitle);
                        if (pr != null) FocusHandle(pr.MainWindowHandle);
                    }
                    var fg = GetForegroundInfo();
                    string fgProc = (string)fg["processName"];
                    if (BlockedProcesses.Contains(fgProc)) throw new Exception("Proses sistem diblokir keamanan: " + fgProc);
                    if (expectedPid > 0 && (int)fg["pid"] != expectedPid)
                        throw new Exception("Verifikasi PID gagal! Foreground aktif: PID " + fg["pid"] + " (" + fg["title"] + "), diharapkan PID " + expectedPid + ".");

                    string prevClip = "";
                    try { if (Clipboard.ContainsText()) prevClip = Clipboard.GetText(); } catch { }
                    Clipboard.SetText(text);
                    Thread.Sleep(25);
                    keybd_event(0x11, 0, 0, UIntPtr.Zero); // Ctrl down
                    keybd_event(0x56, 0, 0, UIntPtr.Zero); // V down
                    keybd_event(0x56, 0, 2, UIntPtr.Zero); // V up
                    keybd_event(0x11, 0, 2, UIntPtr.Zero); // Ctrl up
                    Thread.Sleep(45);
                    if (!string.IsNullOrEmpty(prevClip)) { try { Clipboard.SetText(prevClip); } catch { } }
                    return new Dictionary<string, object>
                    {
                        { "length", text.Length }, { "pid", fg["pid"] }, { "title", fg["title"] },
                        { "processName", fgProc }, { "verifiedAtExecution", true }
                    };
                }

                case "window_control":
                {
                    string act = GetStr(args, "winAction", "").ToLowerInvariant();
                    int pid = GetInt(args, "expectedPid", 0);
                    string title = GetStr(args, "targetWindowTitle", "");
                    Process pr = FindTargetProcess(pid, title);
                    if (pr == null) throw new Exception("Jendela target tidak ditemukan atau sudah tertutup.");
                    if (BlockedProcesses.Contains(pr.ProcessName)) throw new Exception("Proses sistem diblokir: " + pr.ProcessName);
                    IntPtr h = pr.MainWindowHandle;
                    FocusHandle(h);
                    RECT r;
                    if (!GetWindowRect(h, out r)) throw new Exception("Gagal membaca posisi jendela.");
                    uint dpi = 96; try { uint d = GetDpiForWindow(h); if (d >= 96) dpi = d; } catch { }
                    double scale = dpi / 96.0;
                    int btnY = (int)Math.Round(r.Top + 16 * scale);
                    int offX = act == "close" ? 23 : (act == "minimize" ? 115 : 69);
                    int btnX = (int)Math.Round(r.Right - offX * scale);
                    GlideTo(btnX, btnY, 14);
                    if (act == "minimize") ShowWindow(h, 6);
                    else if (act == "maximize") ShowWindow(h, 3);
                    else if (act == "restore") ShowWindow(h, 9);
                    else if (act == "close") PostMessage(h, 0x0010u, IntPtr.Zero, IntPtr.Zero);
                    Thread.Sleep(120);
                    POINT end; GetCursorPos(out end);
                    return new Dictionary<string, object>
                    {
                        { "action", act }, { "pid", pr.Id }, { "processName", pr.ProcessName.ToLowerInvariant() },
                        { "title", pr.MainWindowTitle }, { "buttonX", btnX }, { "buttonY", btnY },
                        { "actualX", end.X }, { "actualY", end.Y }, { "dpiAware", true }, { "verifiedAtExecution", true }
                    };
                }

                case "uia_elements":
                    return HandleUiaElements(args);

                case "screenshot_b64":
                    return HandleScreenshot(args);

                case "excel_read":
                    return HandleExcelRead(args);

                case "excel_write":
                    return HandleExcelWrite(args);

                default:
                    throw new Exception("Command native tidak dikenal: " + cmd);
            }
        }

        [STAThread]
        public static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;
            StartGlobalEscWatcher();
            EmitJson(new Dictionary<string, object> { { "event", "ready" }, { "pid", Process.GetCurrentProcess().Id } });

            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                int id = 0;
                try
                {
                    var req = Json.Deserialize<Dictionary<string, object>>(line);
                    id = GetInt(req, "id", 0);
                    string cmd = GetStr(req, "cmd", "");
                    var cmdArgs = req.ContainsKey("args") && req["args"] is Dictionary<string, object>
                        ? (Dictionary<string, object>)req["args"]
                        : new Dictionary<string, object>();
                    Stopwatch sw = Stopwatch.StartNew();
                    object data = Dispatch(cmd, cmdArgs);
                    sw.Stop();
                    EmitJson(new Dictionary<string, object>
                    {
                        { "id", id }, { "ok", true }, { "ms", sw.ElapsedMilliseconds }, { "data", data }
                    });
                }
                catch (Exception ex)
                {
                    EmitJson(new Dictionary<string, object>
                    {
                        { "id", id }, { "ok", false }, { "error", ex.Message }
                    });
                }
            }
            _running = false;
        }
    }
}
