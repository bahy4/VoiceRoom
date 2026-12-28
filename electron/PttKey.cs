using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

internal static class PttKey
{
    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);

    private static int Main(string[] args)
    {
        // Electron validates the binding against the shared list of Windows virtual keys.
        int key;
        if (args.Length != 1 || !int.TryParse(args[0], out key) || key < 1 || key > 254)
            return 2;

        // The parent owns the pipe. EOF also stops us if Electron crashes.
        var parent = new Thread(() => {
            Console.In.Read();
            Environment.Exit(0);
        });
        parent.IsBackground = true;
        parent.Start();

        bool releasedSinceStart = false;
        bool sentDown = false;
        var heartbeat = Stopwatch.StartNew();
        Console.WriteLine("0");

        while (true)
        {
            bool down = (GetAsyncKeyState(key) & 0x8000) != 0;
            if (!down) releasedSinceStart = true;
            down = down && releasedSinceStart;
            if (down != sentDown || (down && heartbeat.ElapsedMilliseconds >= 250))
            {
                Console.WriteLine(down ? "1" : "0");
                sentDown = down;
                heartbeat.Restart();
            }
            Thread.Sleep(15);
        }
    }
}
