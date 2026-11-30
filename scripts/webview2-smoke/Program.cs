// Test-only host of the same WebView2 runtime that the Tauri desktop uses.
// Initialization follows Microsoft's WebView2 WinForms getting-started guide.
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System.Text.Json;

internal static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length != 2) return 2;
        Environment.SetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "--autoplay-policy=no-user-gesture-required");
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
                // Microsoft's supported in-process CDP API needs no debugging port.
                // Only the test runner's private stdin/stdout pipe carries commands.
                var navigation = new TaskCompletionSource<bool>();
                view.CoreWebView2.NavigationCompleted += (_, e) =>
                {
                    if (e.IsSuccess) navigation.TrySetResult(true);
                    else navigation.TrySetException(new InvalidOperationException("Navigation failed: " + e.WebErrorStatus));
                };
                view.CoreWebView2.Navigate(args[0]);
                await navigation.Task;
                Console.WriteLine("WEBVIEW2_READY");
                while (await Task.Run(() => Console.ReadLine()) is string line)
                {
                    using var request = JsonDocument.Parse(line);
                    var command = request.RootElement;
                    int id = command.GetProperty("id").GetInt32();
                    try
                    {
                        string method = command.GetProperty("method").GetString()!;
                        string result = await view.CoreWebView2.CallDevToolsProtocolMethodAsync(method,
                            command.GetProperty("params").GetRawText());
                        using var json = JsonDocument.Parse(result);
                        Console.WriteLine("CDP " + JsonSerializer.Serialize(new { id, result = json.RootElement }));
                    }
                    catch (Exception error)
                    {
                        Console.WriteLine("CDP " + JsonSerializer.Serialize(new { id, error = error.ToString() }));
                    }
                }
                form.Close();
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
