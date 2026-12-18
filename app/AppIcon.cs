using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace DshHud
{
    /// <summary>
    /// The application icon. It is embedded twice: as the exe's Win32 icon (so Explorer
    /// and the taskbar group by it) and as a managed resource, which is what lets us pick
    /// the 32 px frame for the window and the 16 px frame for the tray instead of
    /// letting Windows downscale one bitmap into a smudge.
    /// </summary>
    internal static class AppIcon
    {
        private static Icon large;
        private static Icon small;

        internal static Icon Large()
        {
            if (large == null) large = Load(SystemInformation.IconSize.Width);
            return large;
        }

        internal static Icon Small()
        {
            if (small == null) small = Load(SystemInformation.SmallIconSize.Width);
            return small;
        }

        private static Icon Load(int size)
        {
            try
            {
                Stream s = typeof(AppIcon).Assembly.GetManifestResourceStream("app.ico");
                if (s != null)
                {
                    using (s)
                    {
                        return new Icon(s, size, size);
                    }
                }
            }
            catch
            {
            }
            try
            {
                Icon exe = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (exe != null) return new Icon(exe, size, size);
            }
            catch
            {
            }
            return SystemIcons.Application;
        }
    }
}
