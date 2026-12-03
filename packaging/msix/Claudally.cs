// Claudally.exe / ClaudallyStartup.exe: starts the Claudally tray for a Store (MSIX) install (#53).
//
// The tray is a PowerShell script. Started through powershell.exe directly - which is what a Start
// menu entry would otherwise have to do - Windows creates a console window before PowerShell has
// read "-WindowStyle Hidden", and the user sees a terminal flash open and shut. This program is a
// windowed (not console) executable, so it has no console of its own, and it starts PowerShell with
// CREATE_NO_WINDOW, so PowerShell never gets one either. Nothing is ever drawn.
//
// The same binary is installed under two names. Started as Claudally.exe (the Start menu entry) it
// asks the tray to open its dashboard; started as ClaudallyStartup.exe (the sign-in startup task) it
// only puts the icon in the notification area. The tray itself is single-instance: a second start
// signals the first and exits.
//
// The package folder is read-only, so the folder Claudally writes to is named in CLAUDALLY_STATE_DIR,
// exactly as claudally-mcp.exe does for the server. Both must agree, or the tray would show settings
// the server does not use.
//
// Built with the .NET Framework compiler that ships in Windows (csc.exe, C# 5): no newer syntax.
using System;
using System.Diagnostics;
using System.IO;

internal static class ClaudallyTray
{
    private static string Quote(string arg)
    {
        return "\"" + arg.Replace("\"", "\\\"") + "\"";
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            string script = Path.Combine(root, "scripts", "tray", "tally-mcp-tray.ps1");
            if (!File.Exists(script)) return 2;

            string state = Environment.GetEnvironmentVariable("CLAUDALLY_STATE_DIR");
            if (state == null || state.Trim().Length == 0 || !Path.IsPathRooted(state))
            {
                state = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Claudally");
            }
            Directory.CreateDirectory(state);

            string self = Path.GetFileNameWithoutExtension(Process.GetCurrentProcess().MainModule.FileName);
            bool atSignIn = self.IndexOf("Startup", StringComparison.OrdinalIgnoreCase) >= 0;

            string powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
            string arguments = "-ExecutionPolicy Bypass -NoProfile -File " + Quote(script) + " -InstallDir " + Quote(root);
            if (!atSignIn) arguments += " -ShowDashboard";

            ProcessStartInfo psi = new ProcessStartInfo(powershell, arguments);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true; // CREATE_NO_WINDOW: no console is ever created for PowerShell
            psi.WorkingDirectory = state;
            psi.EnvironmentVariables["CLAUDALLY_STATE_DIR"] = state;
            psi.EnvironmentVariables["CLAUDALLY_PACKAGED"] = "1";
            using (Process p = Process.Start(psi)) { }
            return 0;
        }
        catch (Exception)
        {
            return 1;
        }
    }
}
