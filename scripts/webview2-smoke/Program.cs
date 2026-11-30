// Test-only host of the same WebView2 runtime that the Tauri desktop uses.
// Initialization follows Microsoft's WebView2 WinForms getting-started guide.
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length != 3) return 2;
        Environment.SetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            $"--remote-debugging-port={args[2]} --remote-debugging-address=127.0.0.1 --autoplay-policy=no-user-gesture-required");
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using var form = new Form { Width = 960, Height = 640, Text = "OpenClipper export regression" };
        using var view = new WebView2
        {
            Dock = DockStyle.Fill,
            CreationProperties = new CoreWebView2CreationProperties { UserDataFolder = args[1] }
        };
        form.Controls.Add(view);
        int exitCode = 0;
        form.Shown += async (_, _) =>
        {
            try
            {
                await view.EnsureCoreWebView2Async(null);
                Console.WriteLine("WebView2 runtime: " + view.CoreWebView2.Environment.BrowserVersionString);
                view.CoreWebView2.Navigate(args[0]);
                _ = Task.Run(() =>
                {
                    Console.ReadLine();
                    if (!form.IsDisposed) form.BeginInvoke((Action)form.Close);
                });
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error);
                exitCode = 1;
                form.Close();
            }
        };
        Application.Run(form);
        return exitCode;
    }
}
