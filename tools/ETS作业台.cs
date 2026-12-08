using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;

class Program
{
    const string Url = "http://127.0.0.1:8901/";
    const string Base = "http://127.0.0.1:8901";

    // 我自己的存活探针：/api/ping 不碰 ETS，ETS 没开也能秒回
    static bool Ping()
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(Base + "/api/ping");
            req.Timeout = 1500;
            req.ReadWriteTimeout = 1500;
            req.Proxy = null;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var sr = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
            {
                if ((int)res.StatusCode != 200) return false;
                return sr.ReadToEnd().IndexOf("ets-workbench", StringComparison.OrdinalIgnoreCase) >= 0;
            }
        }
        catch { return false; }
    }

    // 端口上有没有 HTTP 在应答（旧版本没有 /api/ping，但会回 404/200）
    static bool PortAnswers()
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(Base + "/api/status");
            req.Timeout = 2500;
            req.ReadWriteTimeout = 2500;
            req.Proxy = null;
            using (var res = (HttpWebResponse)req.GetResponse()) return true;
        }
        catch (WebException e)
        {
            return e.Response != null; // 401/404 也算有人在听
        }
        catch { return false; }
    }

    static string FindNode(string dir)
    {
        var cands = new System.Collections.Generic.List<string>();
        // 1) 绿色版：本文件夹 / node 子文件夹 / runtime 子文件夹
        cands.Add(Path.Combine(dir, "node.exe"));
        cands.Add(Path.Combine(dir, @"node\node.exe"));
        cands.Add(Path.Combine(dir, @"runtime\node.exe"));
        // 2) 常规安装位置（64/32 位、用户级安装）
        cands.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe"));
        cands.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"nodejs\node.exe"));
        cands.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\nodejs\node.exe"));
        // 3) nvm-windows / fnm / scoop
        cands.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), @"nvm\node.exe"));
        cands.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @"scoop\shims\node.exe"));
        cands.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @".volta\bin\node.exe"));
        foreach (var p in cands) if (File.Exists(p)) return p;

        // 4) 最后扫 PATH
        var path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var seg in path.Split(';'))
        {
            var s = seg.Trim().Trim('"');
            if (s.Length == 0) continue;
            try { var c = Path.Combine(s, "node.exe"); if (File.Exists(c)) return c; } catch { }
        }
        return null;
    }

    static void Open(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    static void Pause(string msg)
    {
        Console.WriteLine(msg);
        try { Console.ReadKey(true); } catch { }
    }

    [STAThread]
    static int Main(string[] args)
    {
        try { Console.OutputEncoding = Encoding.UTF8; } catch { }
        string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');

        if (Ping())
        {
            Console.WriteLine("作业台已经开着了，直接把页面叫出来：" + Url);
            Open(Url);
            return 0;
        }

        if (PortAnswers())
        {
            Console.WriteLine("这个端口上已经有一个作业台在跑（多半是旧版本）。");
            Console.WriteLine("要换上新版：先双击「停止.bat」关掉它，再打开本程序。");
            Open(Url);
            Thread.Sleep(1200);
            return 0;
        }

        string server = Path.Combine(dir, "server.js");
        if (!File.Exists(server))
        {
            Pause("没找到 server.js，请把本程序和 server.js 放在同一个文件夹里。按任意键退出…");
            return 3;
        }

        string node = FindNode(dir);
        if (node == null)
        {
            Pause("找不到 node.exe。\r\n  ① 装一次 Node.js 18+（https://nodejs.org，选 LTS）后重新打开本程序；\r\n  ② 或者直接双击「启动.bat」，它会帮你自动下载便携版 Node；\r\n  ③ 也可以把 node.exe 放到本文件夹或本文件夹的 node\\ 子文件夹里。\r\n按任意键退出…");
            return 2;
        }

        Console.Title = "ETS 作业台";
        Console.WriteLine("node: " + node);
        Console.WriteLine("启动中… 窗口别关，关掉就等于停掉作业台。");
        Console.WriteLine();

        var psi = new ProcessStartInfo(node, "\"" + server + "\"");
        psi.WorkingDirectory = dir;
        psi.UseShellExecute = false;
        Process proc;
        try { proc = Process.Start(psi); }
        catch (Exception e)
        {
            Pause("启动失败：" + e.Message + "  按任意键退出…");
            return 4;
        }

        bool ok = false;
        for (int i = 0; i < 80; i++)
        {
            if (Ping()) { ok = true; break; }
            // node 自己退了（端口被别人占、语法错等），不用再等
            if (proc != null && proc.HasExited) break;
            Thread.Sleep(250);
        }

        if (ok) Open(Url);
        else
        {
            Console.WriteLine();
            Console.WriteLine("服务没起来。上面几行是原因；如果是「端口被占用」，先双击「停止.bat」再试。");
            Console.WriteLine("按任意键关闭…");
            try { Console.ReadKey(true); } catch { }
        }

        if (proc != null) proc.WaitForExit();
        return ok ? 0 : 5;
    }
}
