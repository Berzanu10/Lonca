// Lonca Tuş Yardımcısı
// Tarayıcı odakta değilken (ör. oyundayken) Lonca'da atanmış kısayol tuşlarını sayfaya bildirir.
//  - Yalnızca sayfanın istediği en fazla iki tuşun basılı olup olmadığına bakar; başka tuş okumaz, kaydetmez.
//  - Yalnızca bu bilgisayardan (localhost) erişilir; her site için ilk seferde kullanıcıdan onay alır.
//  - Tuşu "yutmaz": oyun da aynı tuşu görmeye devam eder.
// Protokol: sayfa -> "watch s50 s47" (s = tarama kodu, v = sanal tuş), yardımcı -> "pending|ready|denied|down s50|up s50"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.WebSockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Lonca Tuş Yardımcısı")]
[assembly: AssemblyProduct("Lonca")]
[assembly: AssemblyVersion("1.0.0.0")]

static class Program
{
    const int Port = 47821;
    const int MaxKeys = 2;
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string RunName = "LoncaTus";

    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] static extern uint MapVirtualKeyEx(uint code, uint type, IntPtr layout);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, IntPtr pid);
    [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint thread);

    class Client
    {
        public WebSocket Socket;
        public volatile string[] Keys = new string[0];
        public readonly HashSet<string> Down = new HashSet<string>(); // yalnızca tarama iş parçacığı kullanır
        readonly SemaphoreSlim sendLock = new SemaphoreSlim(1, 1);

        public async Task Send(string text)
        {
            await sendLock.WaitAsync().ConfigureAwait(false);
            try
            {
                if (Socket.State == WebSocketState.Open)
                    await Socket.SendAsync(new ArraySegment<byte>(Encoding.UTF8.GetBytes(text)),
                        WebSocketMessageType.Text, true, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception) { }
            finally { sendLock.Release(); }
        }
    }

    static readonly List<Client> clients = new List<Client>();
    static readonly Dictionary<string, Task<bool>> decisions = new Dictionary<string, Task<bool>>();
    static readonly string originsFile = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "LoncaTus", "izinli-siteler.txt");
    static Form ui;

    [STAThread]
    static void Main()
    {
        bool first;
        using (new Mutex(true, "LoncaTusYardimcisi", out first))
        {
            if (!first) { MessageBox.Show("Lonca Tuş Yardımcısı zaten çalışıyor (saatin yanındaki simgelerde).", "Lonca"); return; }
            Application.EnableVisualStyles();

            var listener = new HttpListener();
            listener.Prefixes.Add("http://localhost:" + Port + "/");
            try { listener.Start(); }
            catch (Exception ex) { MessageBox.Show("Yardımcı başlatılamadı: " + ex.Message, "Lonca"); return; }

            ui = new Form { ShowInTaskbar = false, TopMost = true };
            var handle = ui.Handle; // görünmeyen pencere: onay kutusunu arayüz iş parçacığında açmak için

            var autoStart = new MenuItem("Windows ile başlat") { Checked = AutoStartEnabled() };
            autoStart.Click += delegate { SetAutoStart(!autoStart.Checked); autoStart.Checked = AutoStartEnabled(); };
            var forget = new MenuItem("Site izinlerini sıfırla", delegate
            {
                try { File.Delete(originsFile); } catch (Exception) { }
                lock (decisions) decisions.Clear();
                lock (clients) foreach (var c in clients) c.Socket.Abort();
            });
            var tray = new NotifyIcon
            {
                Icon = SystemIcons.Application,
                Text = "Lonca Tuş Yardımcısı",
                Visible = true,
                ContextMenu = new ContextMenu(new[] { autoStart, forget, new MenuItem("Çıkış", delegate { Application.Exit(); }) })
            };
            tray.ShowBalloonTip(4000, "Lonca Tuş Yardımcısı", "Çalışıyor. Lonca'da 'Arka planda da çalışsın' ayarını aç.", ToolTipIcon.Info);

            new Thread(PollKeys) { IsBackground = true }.Start();
            Task.Run(() => AcceptLoop(listener));
            Application.Run();
            tray.Dispose();
        }
    }

    static bool AutoStartEnabled()
    {
        using (var k = Registry.CurrentUser.OpenSubKey(RunKey))
            return k != null && (k.GetValue(RunName) as string) == "\"" + Application.ExecutablePath + "\"";
    }

    static void SetAutoStart(bool on)
    {
        using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
            if (on) k.SetValue(RunName, "\"" + Application.ExecutablePath + "\""); else k.DeleteValue(RunName, false);
    }

    static async Task AcceptLoop(HttpListener listener)
    {
        while (true)
        {
            HttpListenerContext ctx;
            try { ctx = await listener.GetContextAsync(); }
            catch (Exception) { if (!listener.IsListening) return; continue; }
            var ignored = Handle(ctx);
        }
    }

    static async Task Handle(HttpListenerContext ctx)
    {
        Client client = null;
        try
        {
            string origin = NormalizeOrigin(ctx.Request.Headers["Origin"]);
            if (!ctx.Request.IsWebSocketRequest || origin == null)
            {
                ctx.Response.StatusCode = 403;
                ctx.Response.Close();
                return;
            }
            var socket = (await ctx.AcceptWebSocketAsync(null)).WebSocket;
            client = new Client { Socket = socket };

            var decision = Decide(origin);
            if (!decision.IsCompleted) await client.Send("pending");
            if (!await decision)
            {
                await client.Send("denied");
                await socket.CloseOutputAsync(WebSocketCloseStatus.PolicyViolation, "denied", CancellationToken.None);
                // Karşı taraf kapatmadan soketi yok edersek "denied" mesajı yolda kaybolabilir
                await Task.WhenAny(socket.ReceiveAsync(new ArraySegment<byte>(new byte[256]), CancellationToken.None), Task.Delay(2000));
                return;
            }
            lock (clients) clients.Add(client);
            await client.Send("ready");

            var buffer = new byte[256];
            while (socket.State == WebSocketState.Open)
            {
                var r = await socket.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None);
                if (r.MessageType != WebSocketMessageType.Text || !r.EndOfMessage) break;
                var parts = Encoding.UTF8.GetString(buffer, 0, r.Count).Split(' ');
                if (parts[0] == "watch")
                    client.Keys = parts.Skip(1).Where(ValidKey).Distinct().Take(MaxKeys).ToArray();
            }
        }
        catch (Exception) { }
        finally
        {
            if (client != null)
            {
                lock (clients) clients.Remove(client);
                client.Socket.Dispose();
            }
        }
    }

    static string NormalizeOrigin(string origin)
    {
        Uri u;
        if (!Uri.TryCreate(origin, UriKind.Absolute, out u)) return null;
        if (u.Scheme != "https" && !(u.Scheme == "http" && u.IsLoopback)) return null;
        return u.GetLeftPart(UriPartial.Authority);
    }

    // Site başına tek onay kutusu; "Evet" kalıcı, "Hayır" yardımcı kapanana kadar geçerli
    static Task<bool> Decide(string origin)
    {
        lock (decisions)
        {
            Task<bool> t;
            if (decisions.TryGetValue(origin, out t)) return t;
            var tcs = new TaskCompletionSource<bool>();
            decisions[origin] = tcs.Task;
            if (File.Exists(originsFile) && File.ReadAllLines(originsFile).Contains(origin)) { tcs.SetResult(true); return tcs.Task; }
            ui.BeginInvoke((Action)delegate
            {
                bool ok = MessageBox.Show(ui,
                    origin + "\n\nBu site, atadığın kısayol tuşlarına (en fazla 2 tuş) başka bir uygulamadayken bastığında haber almak istiyor.\n\n" +
                    "Adres senin Lonca adresinse Evet'e bas.",
                    "Lonca Tuş Yardımcısı", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
                if (ok)
                {
                    try
                    {
                        Directory.CreateDirectory(Path.GetDirectoryName(originsFile));
                        File.AppendAllLines(originsFile, new[] { origin });
                    }
                    catch (Exception) { }
                }
                Task.Run(() => tcs.SetResult(ok));
            });
            return tcs.Task;
        }
    }

    static bool ValidKey(string key)
    {
        int n;
        return key.Length > 1 && (key[0] == 's' || key[0] == 'v')
            && int.TryParse(key.Substring(1), NumberStyles.None, CultureInfo.InvariantCulture, out n) && n > 0 && n <= 0xFFFF;
    }

    static bool IsDown(string key, IntPtr layout)
    {
        int code = int.Parse(key.Substring(1), CultureInfo.InvariantCulture);
        // Tarama kodu tuşun fiziksel yeridir; tarayıcıdaki e.code ile aynı tuşu her klavye düzeninde bulur
        int vk = key[0] == 'v' ? code : (int)MapVirtualKeyEx((uint)code, 3 /* MAPVK_VSC_TO_VK_EX */, layout);
        return vk > 0 && vk < 256 && (GetAsyncKeyState(vk) & 0x8000) != 0;
    }

    static void PollKeys()
    {
        while (true)
        {
            Client[] list;
            lock (clients) list = clients.ToArray();
            if (list.Length == 0) { Thread.Sleep(250); continue; }

            var layout = GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero));
            foreach (var c in list)
            {
                var keys = c.Keys;
                foreach (var old in c.Down.Where(k => !keys.Contains(k)).ToArray()) { c.Down.Remove(old); var a = c.Send("up " + old); }
                foreach (var k in keys)
                {
                    bool down = IsDown(k, layout);
                    if (down && c.Down.Add(k)) { var a = c.Send("down " + k); }
                    else if (!down && c.Down.Remove(k)) { var a = c.Send("up " + k); }
                }
            }
            Thread.Sleep(10);
        }
    }
}
