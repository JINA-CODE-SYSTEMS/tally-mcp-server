// claudally-mcp.exe: the stable command an AI app runs to start Claudally from a Store (MSIX) install.
//
// Why this exists (#53). A packaged app lives in WindowsApps\<name>_<version>_..., a path that changes
// with every update, and an app execution alias cannot carry arguments. So a client config cannot say
// "node <path>\dist\index.mjs" the way the classic installer's does. It says "claudally-mcp.exe"
// instead, and this program - at the package root, exposed through the alias - starts the bundled
// node with the server script next to it.
//
// It must be invisible on the wire: stdin, stdout and stderr are the MCP channel, so they are handed
// straight to node and nothing is ever written to stdout here. The package folder is read-only, so
// the folder Claudally writes to is named for it in CLAUDALLY_STATE_DIR.
//
// It must be invisible on screen too. An AI app starts this hidden, with no console at all (Electron
// apps pass windowsHide, i.e. CREATE_NO_WINDOW). node is a console program: started the ordinary way
// from a process that has no console, Windows gives it a NEW console - a terminal window that pops
// up on the user's desktop - and its standard handles point at that console instead of the pipes.
// So node is created with our standard handles passed explicitly, and with CREATE_NO_WINDOW whenever
// we have no console of our own. Run from a terminal, we have one and node simply shares it.
//
// Built with the .NET Framework compiler that ships in Windows (csc.exe, C# 5): no newer syntax.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class ClaudallyMcp
{
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const uint INFINITE = 0xFFFFFFFF;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string applicationName, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory, ref STARTUPINFO startupInfo, out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int which);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetConsoleWindow();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    // One of our own standard handles, marked inheritable so the child can use it. A missing handle
    // (0 or INVALID) is passed on as it is: the child then has no such stream, exactly as we do not.
    private static IntPtr InheritableStdHandle(int which)
    {
        IntPtr h = GetStdHandle(which);
        if (h != IntPtr.Zero && h != INVALID_HANDLE_VALUE) SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        return h;
    }

    // Standard Windows command-line quoting: what CommandLineToArgvW (and node) will undo.
    private static string Quote(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return arg;
        StringBuilder sb = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') { backslashes++; continue; }
            if (c == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); backslashes = 0; continue; }
            sb.Append('\\', backslashes); backslashes = 0; sb.Append(c);
        }
        sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    // If this launcher is killed, node must not be left running with nobody on the other end of
    // its pipes: put it in a job that dies with our handle. Best effort - never a reason to fail.
    private static void TieLifetimeTo(IntPtr childProcess)
    {
        try
        {
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return;
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)))) return;
            AssignProcessToJobObject(job, childProcess);
            // The job handle is deliberately never closed: it closes when this process ends.
        }
        catch (Exception) { }
    }

    private static int Fail(string message)
    {
        Console.Error.WriteLine("[claudally-mcp] " + message);
        return 1;
    }

    private static int Main(string[] args)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string node = Path.Combine(root, "node-portable", "node.exe"); // same place as the classic installer, so the scripts that look for it agree
        string script = Path.Combine(root, "dist", "index.mjs");
        // "claudally-mcp.exe --client-config <args>" runs the connect tool instead of the server.
        // Windows refuses ("Access is denied") to start a program inside a Store package from a
        // process outside it, and the PowerShell windows the tray opens are outside it. This
        // launcher is reached through the alias, which Windows always starts inside the package, so
        // the scripts go through it to reach node.
        if (args.Length > 0 && args[0] == "--client-config")
        {
            script = Path.Combine(root, "dist", "client-config.mjs");
            string[] rest = new string[args.Length - 1];
            Array.Copy(args, 1, rest, 0, rest.Length);
            args = rest;
        }
        if (!File.Exists(node)) return Fail("node.exe is missing from the package: " + node);
        if (!File.Exists(script)) return Fail("a script is missing from the package: " + script);

        string state = Environment.GetEnvironmentVariable("CLAUDALLY_STATE_DIR");
        if (state == null || state.Trim().Length == 0 || !Path.IsPathRooted(state))
        {
            state = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Claudally");
        }
        try { Directory.CreateDirectory(state); }
        catch (Exception e) { return Fail("cannot create the settings folder " + state + ": " + e.Message); }

        StringBuilder commandLine = new StringBuilder(Quote(node));
        commandLine.Append(' ');
        commandLine.Append(Quote(script));
        foreach (string a in args) { commandLine.Append(' '); commandLine.Append(Quote(a)); }

        // The child inherits our environment, so set these on ourselves.
        Environment.SetEnvironmentVariable("CLAUDALLY_STATE_DIR", state);
        Environment.SetEnvironmentVariable("CLAUDALLY_PACKAGED", "1");

        // Ctrl+C reaches node as well; let node decide how to stop and report its exit code.
        Console.CancelKeyPress += delegate (object sender, ConsoleCancelEventArgs e) { e.Cancel = true; };

        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = InheritableStdHandle(-10);
        si.hStdOutput = InheritableStdHandle(-11);
        si.hStdError = InheritableStdHandle(-12);

        // Suspended first, so node is inside the job before it runs a single instruction.
        uint flags = CREATE_SUSPENDED;
        if (GetConsoleWindow() == IntPtr.Zero) flags |= CREATE_NO_WINDOW;

        PROCESS_INFORMATION pi;
        if (!CreateProcess(node, commandLine, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, null, ref si, out pi))
        {
            return Fail("could not start node (Windows error " + Marshal.GetLastWin32Error() + ")");
        }
        TieLifetimeTo(pi.hProcess);
        ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
        WaitForSingleObject(pi.hProcess, INFINITE);
        uint exitCode;
        if (!GetExitCodeProcess(pi.hProcess, out exitCode)) exitCode = 1;
        CloseHandle(pi.hProcess);
        return unchecked((int)exitCode);
    }
}
