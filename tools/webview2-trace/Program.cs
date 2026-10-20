using System.Windows.Forms;

namespace CodeMcp.WebView2Trace;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Contains("--self-test")) return SelfTest.Run();
        if (args.Contains("--help") || args.Contains("-h"))
        {
            MessageBox.Show("WebView2 Trace\n\n--url URL --profile DIR --output DIR --commands FILE --script FILE\n" +
                "--allow-input --allow-script --allow-cdp --allow-submit --runtime-config FILE --wsl-distro NAME\n" +
                "--network --console --sample-ms 1000 --exit-after-script\n\n" +
                "Default profile is isolated. Sharing a Desktop profile requires closing Desktop first.",
                "WebView2 Trace", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 0;
        }
        try
        {
            var options = TraceOptions.Parse(args);
            ApplicationConfiguration.Initialize();
            Application.Run(new TraceWindow(options));
            return 0;
        }
        catch (Exception ex)
        {
            MessageBox.Show(ex.Message, "WebView2 Trace", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
