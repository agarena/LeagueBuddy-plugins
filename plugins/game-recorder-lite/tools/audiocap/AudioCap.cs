// AudioCap.cs — LeagueBuddy game-recorder-lite 自带 WASAPI 系统环回采集器
// 许可证：GPL-3.0-only（随插件公开源码）
// 编译目标：.NET Framework 4.x（Windows 10/11 系统自带运行时），C# 5 语法。
//
// 功能：
//   1. 通过 WASAPI loopback 采集 Windows 默认扬声器/耳机正在播放的声音（游戏声音/系统输出）。
//   2. 统一输出 48000Hz / 16bit / 立体声原始 PCM（s16le），通过本机 127.0.0.1 TCP 发给 ffmpeg。
//   3. 按 QPC 墙钟严格定速输出：每 1 秒墙钟发出恰好 48000 帧采样；无声音/设备断开时补静音，
//      队列积压超限丢弃最旧样本，从根上杜绝「静音后音画错位」和「越录越偏」。
//   4. 死亡契约：监控父进程与 stdin。stdin EOF（Node 宿主死亡，含 TerminateProcess 强杀）或
//      收到 QUIT 指令时立即退出；若因宿主死亡退出，会一并清理受守护（GUARD）的 ffmpeg 进程。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;

namespace LeagueBuddyAudioCap
{
    internal static class Native
    {
        public const int CLSCTX_ALL = 0x17;

        [DllImport("ole32.dll")]
        public static extern int CoInitializeEx(IntPtr pvReserved, uint dwCoInit);

        [DllImport("ole32.dll")]
        public static extern void CoUninitialize();

        [DllImport("ole32.dll")]
        public static extern void CoTaskMemFree(IntPtr pv);

        [DllImport("ole32.dll", ExactSpelling = true, PreserveSig = false)]
        public static extern void CoCreateInstance(
            ref Guid rclsid,
            IntPtr pUnkOuter,
            uint dwClsContext,
            ref Guid riid,
            [MarshalAs(UnmanagedType.IUnknown)] out object ppv);

        [StructLayout(LayoutKind.Sequential)]
        public struct WAVEFORMATEX
        {
            public ushort wFormatTag;
            public ushort nChannels;
            public uint nSamplesPerSec;
            public uint nAvgBytesPerSec;
            public ushort nBlockAlign;
            public ushort wBitsPerSample;
            public ushort cbSize;
        }
    }

    internal static class AudioIds
    {
        public static readonly Guid CLSID_MMDeviceEnumerator = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
        public static readonly Guid IID_IMMDeviceEnumerator = new Guid("A95664D2-9614-4F35-A746-DE8DB63617E6");
        public static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
        public static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317");
    }

    [ComImport]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint dwStateMask, out IntPtr ppDevices);
        [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IntPtr ppEndpoint);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IntPtr ppDevice);
        [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr pClient);
        [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr pClient);
    }

    [ComImport]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, out IntPtr ppInterface);
        [PreserveSig] int OpenPropertyStore(uint stgmAccess, out IntPtr ppProperties);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
        [PreserveSig] int GetState(out uint pdwState);
    }

    [ComImport]
    [Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr audioSessionGuid);
        [PreserveSig] int GetBufferSize(out uint pnNumBufferFrames);
        [PreserveSig] int GetStreamLatency(out long phnsLatency);
        [PreserveSig] int GetCurrentPadding(out uint pnNumPaddingFrames);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr pFormat, IntPtr ppClosestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr ppDeviceFormat);
        [PreserveSig] int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);
        [PreserveSig] int GetService(ref Guid riid, out IntPtr ppv);
    }

    [ComImport]
    [Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
        [PreserveSig] int ReleaseBuffer(uint numFramesRead);
        [PreserveSig] int GetNextPacketSize(out uint pNextPacketSize);
    }

    internal sealed class WasapiLoopback : IDisposable
    {
        public const int E_RENDER = 0;
        public const int E_CONSOLE = 0;
        public const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
        public const uint AUDCLNT_STREAMFLAGS_NOPERSIST = 0x00080000;
        public const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
        public const uint AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
        public const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x00000002;
        public const int AUDCLNT_E_DEVICE_INVALIDATED = unchecked((int)0x88890004);
        public const int AUDCLNT_E_SERVICE_NOT_RUNNING = unchecked((int)0x88890010);

        private IMMDeviceEnumerator _enumerator;
        private IMMDevice _device;
        private IAudioClient _client;
        private IAudioCaptureClient _capture;
        private IntPtr _fmtPtr;
        private int _srcSampleRate = 48000;
        private int _srcChannels = 2;
        private int _srcBits = 16;
        private bool _srcIsFloat;
        private bool _manualConvert;
        private bool _started;
        private double _resamplePos;

        public int SampleRate { get { return 48000; } }
        public int Channels { get { return 2; } }

        public WasapiLoopback()
        {
            OpenDevice();
        }

        private void OpenDevice()
        {
            StopAndRelease();

            object obj = null;
            Guid iidEnum = AudioIds.IID_IMMDeviceEnumerator;
            Guid clsidEnum = AudioIds.CLSID_MMDeviceEnumerator;
            Native.CoCreateInstance(ref clsidEnum, IntPtr.Zero, Native.CLSCTX_ALL, ref iidEnum, out obj);
            _enumerator = (IMMDeviceEnumerator)obj;

            IntPtr devPtr = IntPtr.Zero;
            int hr = _enumerator.GetDefaultAudioEndpoint(E_RENDER, E_CONSOLE, out devPtr);
            if (hr != 0 || devPtr == IntPtr.Zero) throw new COMException("GetDefaultAudioEndpoint failed", hr);
            _device = (IMMDevice)Marshal.GetObjectForIUnknown(devPtr);
            Marshal.Release(devPtr);

            Guid iidClient = AudioIds.IID_IAudioClient;
            IntPtr clientPtr = IntPtr.Zero;
            hr = _device.Activate(ref iidClient, Native.CLSCTX_ALL, IntPtr.Zero, out clientPtr);
            LogHr("IMMDevice.Activate", hr);
            if (hr != 0 || clientPtr == IntPtr.Zero) throw new COMException("IMMDevice.Activate failed 0x" + ((uint)hr).ToString("X8"), hr);
            _client = (IAudioClient)Marshal.GetObjectForIUnknown(clientPtr);
            Marshal.Release(clientPtr);

            // 优先请求系统音频引擎直接转换为 48kHz / 16bit / 立体声
            _manualConvert = false;
            IntPtr req = AllocPcmFormat(48000, 2, 16);
            uint flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_NOPERSIST | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
            hr = _client.Initialize(0, flags, 500000, 0, req, IntPtr.Zero);
            Marshal.FreeCoTaskMem(req);
            LogHr("Initialize(AUTOCONVERTPCM)", hr);

            if (hr != 0)
            {
                // 回退：按设备混音格式采集并自行转换
                IntPtr mixPtr = IntPtr.Zero;
                hr = _client.GetMixFormat(out mixPtr);
                if (hr != 0 || mixPtr == IntPtr.Zero) throw new COMException("GetMixFormat failed", hr);
                _fmtPtr = mixPtr;
                _srcChannels = Marshal.ReadInt16(mixPtr, 2);
                _srcSampleRate = (int)Marshal.ReadInt32(mixPtr, 4);
                _srcBits = Marshal.ReadInt16(mixPtr, 14);
                ushort tag = (ushort)Marshal.ReadInt16(mixPtr, 0);
                if (tag == 0xFFFE && mixPtr != IntPtr.Zero)
                {
                    ushort subTag = (ushort)Marshal.ReadInt16(mixPtr, 24);
                    tag = subTag;
                }
                _srcIsFloat = (tag == 3);
                _manualConvert = true;
                uint manualFlags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_NOPERSIST;
                hr = _client.Initialize(0, manualFlags, 500000, 0, mixPtr, IntPtr.Zero);
                LogHr("Initialize(mix)", hr);
                if (hr != 0) throw new COMException("AudioClient.Initialize (mix format) failed 0x" + ((uint)hr).ToString("X8"), hr);
            }

            Guid iidCap = AudioIds.IID_IAudioCaptureClient;
            IntPtr capPtr = IntPtr.Zero;
            hr = _client.GetService(ref iidCap, out capPtr);
            LogHr("GetService(IAudioCaptureClient)", hr);
            if (hr != 0 || capPtr == IntPtr.Zero) throw new COMException("GetService failed 0x" + ((uint)hr).ToString("X8"), hr);
            _capture = (IAudioCaptureClient)Marshal.GetObjectForIUnknown(capPtr);
            Marshal.Release(capPtr);

            hr = _client.Start();
            LogHr("AudioClient.Start", hr);
            if (hr != 0) throw new COMException("AudioClient.Start failed 0x" + ((uint)hr).ToString("X8"), hr);
            _started = true;
            _resamplePos = 0;
        }

        private static void LogHr(string what, int hr)
        {
            if (hr != 0) Console.Error.WriteLine("AUDIO_HR " + what + " = 0x" + ((uint)hr).ToString("X8", CultureInfo.InvariantCulture));
        }

        private static IntPtr AllocPcmFormat(int sampleRate, short channels, short bits)
        {
            IntPtr p = Marshal.AllocCoTaskMem(18);
            for (int i = 0; i < 18; i += 2) Marshal.WriteInt16(p, i, 0);
            ushort blockAlign = (ushort)(channels * (bits / 8));
            Marshal.WriteInt16(p, 0, 1); // WAVE_FORMAT_PCM
            Marshal.WriteInt16(p, 2, channels);
            Marshal.WriteInt32(p, 4, sampleRate);
            Marshal.WriteInt32(p, 8, sampleRate * blockAlign);
            Marshal.WriteInt16(p, 12, (short)blockAlign);
            Marshal.WriteInt16(p, 14, bits);
            Marshal.WriteInt16(p, 16, 0);
            return p;
        }

        // 读取当前设备所有就绪数据包，追加转换为 48kHz 立体声 short 交错样本列表
        public void DrainInto(List<short> output)
        {
            if (_capture == null || !_started) return;
            while (true)
            {
                uint packetFrames = 0;
                int hr = _capture.GetNextPacketSize(out packetFrames);
                if (hr != 0) throw new COMException("GetNextPacketSize failed", hr);
                if (packetFrames == 0) break;

                IntPtr data = IntPtr.Zero;
                uint framesRead = 0;
                uint flags = 0;
                ulong devPos = 0, qpcPos = 0;
                hr = _capture.GetBuffer(out data, out framesRead, out flags, out devPos, out qpcPos);
                if (hr != 0)
                {
                    _capture.ReleaseBuffer(0);
                    throw new COMException("GetBuffer failed", hr);
                }

                if (!_manualConvert)
                {
                    // 直接就是 48kHz 16bit 立体声
                    if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || data == IntPtr.Zero)
                    {
                        for (int i = 0; i < (int)framesRead * 2; i++) output.Add(0);
                    }
                    else
                    {
                        int bytes = (int)framesRead * 4;
                        byte[] raw = new byte[bytes];
                        Marshal.Copy(data, raw, 0, bytes);
                        for (int i = 0; i < bytes; i += 2)
                        {
                            output.Add((short)(raw[i] | (raw[i + 1] << 8)));
                        }
                    }
                }
                else
                {
                    AppendManualResampled(output, data, (int)framesRead, (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0);
                }

                _capture.ReleaseBuffer(framesRead);
            }
        }

        private double ReadSourceFrameAsLeftRight(IntPtr data, int frameIndex, out double r)
        {
            int bytesPerSample = _srcBits / 8;
            long offset = (long)frameIndex * _srcChannels * bytesPerSample;
            double l;
            IntPtr lp = IntPtr.Add(data, (int)offset);
            if (_srcIsFloat && _srcBits == 32)
            {
                float fl = BitConverter.ToSingle(BitConverter.GetBytes(Marshal.ReadInt32(lp)), 0);
                l = fl;
                if (_srcChannels > 1)
                {
                    float fr = BitConverter.ToSingle(BitConverter.GetBytes(Marshal.ReadInt32(IntPtr.Add(lp, 4))), 0);
                    r = fr;
                }
                else r = l;
            }
            else if (_srcBits == 16)
            {
                l = Marshal.ReadInt16(lp) / 32768.0;
                r = _srcChannels > 1 ? (Marshal.ReadInt16(IntPtr.Add(lp, 2)) / 32768.0) : l;
            }
            else if (_srcBits == 32)
            {
                l = Marshal.ReadInt32(lp) / 2147483648.0;
                r = _srcChannels > 1 ? (Marshal.ReadInt32(IntPtr.Add(lp, 4)) / 2147483648.0) : l;
            }
            else
            {
                l = 0; r = 0;
            }
            if (l > 1.0) l = 1.0; if (l < -1.0) l = -1.0;
            if (r > 1.0) r = 1.0; if (r < -1.0) r = -1.0;
            return l;
        }

        private void AppendManualResampled(List<short> output, IntPtr data, int frameCount, bool silent)
        {
            if (frameCount <= 0) return;
            if (silent || data == IntPtr.Zero)
            {
                int outFrames = (int)Math.Round((double)frameCount * 48000.0 / _srcSampleRate);
                for (int i = 0; i < outFrames * 2; i++) output.Add(0);
                _resamplePos = 0;
                return;
            }
            // 线性插值重采样到 48kHz
            double step = (double)_srcSampleRate / 48000.0;
            while (_resamplePos < frameCount - 1)
            {
                int idx = (int)_resamplePos;
                double frac = _resamplePos - idx;
                double r0, r1;
                double l0 = ReadSourceFrameAsLeftRight(data, idx, out r0);
                double l1 = ReadSourceFrameAsLeftRight(data, idx + 1, out r1);
                double l = l0 + (l1 - l0) * frac;
                double rr = r0 + (r1 - r0) * frac;
                output.Add((short)Math.Round(l * 32767.0));
                output.Add((short)Math.Round(rr * 32767.0));
                _resamplePos += step;
            }
            _resamplePos -= frameCount;
            if (_resamplePos < 0) _resamplePos = 0;
        }

        public void HandleDeviceError(Exception ex)
        {
            int hr = ex is COMException ? ((COMException)ex).ErrorCode : (ex.HResult);
            Console.Error.WriteLine("AUDIO_WARN device error hr=0x" + ((uint)hr).ToString("X8", CultureInfo.InvariantCulture));
            StopAndRelease();
        }

        private void StopAndRelease()
        {
            try { if (_client != null && _started) _client.Stop(); } catch { }
            _started = false;
            if (_capture != null) { try { Marshal.FinalReleaseComObject(_capture); } catch { } _capture = null; }
            if (_client != null) { try { Marshal.FinalReleaseComObject(_client); } catch { } _client = null; }
            if (_device != null) { try { Marshal.FinalReleaseComObject(_device); } catch { } _device = null; }
            if (_fmtPtr != IntPtr.Zero) { Native.CoTaskMemFree(_fmtPtr); _fmtPtr = IntPtr.Zero; }
            if (_enumerator != null) { try { Marshal.FinalReleaseComObject(_enumerator); } catch { } _enumerator = null; }
        }

        public void Reopen()
        {
            StopAndRelease();
            OpenDevice();
        }

        public void Dispose()
        {
            StopAndRelease();
        }
    }

    internal sealed class ShortRing
    {
        private readonly short[] _buf;
        private readonly int _capFrames;
        private long _headFrames;
        private long _countFrames;

        public ShortRing(int capacityFrames)
        {
            _capFrames = capacityFrames;
            _buf = new short[capacityFrames * 2];
            _headFrames = 0;
            _countFrames = 0;
        }

        public long CountFrames { get { return _countFrames; } }

        public void Enqueue(List<short> stereoSamples)
        {
            int frames = stereoSamples.Count / 2;
            int pos = 0;
            for (int i = 0; i < frames; i++)
            {
                if (_countFrames == _capFrames)
                {
                    // 队列满：丢弃最旧帧
                    _headFrames = (_headFrames + 1) % _capFrames;
                    _countFrames--;
                }
                long tail = (_headFrames + _countFrames) % _capFrames;
                _buf[tail * 2] = stereoSamples[pos++];
                _buf[tail * 2 + 1] = stereoSamples[pos++];
                _countFrames++;
            }
        }

        // 弹出 n 帧写入字节数组（不足补静音）；返回实际弹出的真实样本帧数
        public int PopFramesInto(byte[] dest, int destOffsetBytes, int frames)
        {
            int realFrames = frames < (int)_countFrames ? frames : (int)_countFrames;
            int p = destOffsetBytes;
            for (int i = 0; i < frames; i++)
            {
                short l = 0, r = 0;
                if (i < realFrames)
                {
                    long idx = (_headFrames + i) % _capFrames;
                    l = _buf[idx * 2];
                    r = _buf[idx * 2 + 1];
                }
                dest[p++] = (byte)(l & 0xff);
                dest[p++] = (byte)((l >> 8) & 0xff);
                dest[p++] = (byte)(r & 0xff);
                dest[p++] = (byte)((r >> 8) & 0xff);
            }
            int consume = realFrames;
            _headFrames = (_headFrames + consume) % _capFrames;
            _countFrames -= consume;
            return realFrames;
        }

        public void DropOldestFrames(long frames)
        {
            long f = frames > _countFrames ? _countFrames : frames;
            _headFrames = (_headFrames + f) % _capFrames;
            _countFrames -= f;
        }
    }

    internal static class Program
    {
        private static volatile bool _quit = false;
        private static volatile bool _deathByParent = false;
        private static volatile string _quitReason = "unknown";
        private static Process _guardProc = null;
        private static readonly object _guardLock = new object();

        private static double GetArgDouble(string[] args, string name, double def)
        {
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase))
                {
                    double v;
                    if (double.TryParse(args[i + 1], NumberStyles.Float, CultureInfo.InvariantCulture, out v)) return v;
                }
            }
            return def;
        }

        private static void LogLine(string line)
        {
            try { Console.Error.WriteLine(line); Console.Error.Flush(); } catch { }
        }

        private static void StdinMonitorThread()
        {
            try
            {
                while (true)
                {
                    string line = Console.In.ReadLine();
                    if (line == null)
                    {
                        // stdin EOF：Node 端管道断开（进程退出或被强杀）
                        _deathByParent = true;
                        _quitReason = "stdin-eof";
                        _quit = true;
                        break;
                    }
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    if (line.StartsWith("QUIT", StringComparison.OrdinalIgnoreCase))
                    {
                        _quitReason = "quit-command";
                        _quit = true;
                        break;
                    }
                    if (line.StartsWith("GUARD ", StringComparison.OrdinalIgnoreCase))
                    {
                        string[] parts = line.Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                        if (parts.Length >= 3)
                        {
                            int pid;
                            long startMs;
                            if (int.TryParse(parts[1], out pid) && long.TryParse(parts[2], out startMs))
                            {
                                try
                                {
                                    Process p = Process.GetProcessById(pid);
                                    DateTime epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
                                    long actualMs = (long)(p.StartTime.ToUniversalTime() - epoch).TotalMilliseconds;
                                    if (Math.Abs(actualMs - startMs) < 5000)
                                    {
                                        lock (_guardLock) { _guardProc = p; }
                                        LogLine("GUARD_OK pid=" + pid.ToString(CultureInfo.InvariantCulture));
                                    }
                                    else
                                    {
                                        LogLine("GUARD_SKIP pid-start-mismatch");
                                    }
                                }
                                catch (Exception ex)
                                {
                                    LogLine("GUARD_SKIP " + ex.Message);
                                }
                            }
                        }
                    }
                }
            }
            catch
            {
                _deathByParent = true;
                _quitReason = "stdin-error";
                _quit = true;
            }
        }

        private static void ParentWatchThread(int parentPid)
        {
            if (parentPid <= 0) return;
            try
            {
                Process parent = Process.GetProcessById(parentPid);
                while (!_quit)
                {
                    Thread.Sleep(100);
                    if (parent.HasExited)
                    {
                        _deathByParent = true;
                        _quitReason = "parent-exited";
                        _quit = true;
                        break;
                    }
                }
            }
            catch
            {
                _deathByParent = true;
                _quitReason = "parent-missing";
                _quit = true;
            }
        }

        private static void CleanupGuardIfNeeded()
        {
            if (!_deathByParent) return;
            lock (_guardLock)
            {
                if (_guardProc != null)
                {
                    try
                    {
                        if (!_guardProc.HasExited) _guardProc.Kill();
                    }
                    catch { }
                }
            }
        }

        private static int Main(string[] args)
        {
            int tcpPort = (int)GetArgDouble(args, "--tcp-port", 0);
            int parentPid = (int)GetArgDouble(args, "--parent-pid", 0);
            if (parentPid <= 0) parentPid = 0;
            const int SAMPLE_RATE = 48000;
            const int BYTES_PER_FRAME = 4;

            Thread stdinThread = new Thread(StdinMonitorThread);
            stdinThread.IsBackground = true;
            stdinThread.Start();
            if (parentPid > 0)
            {
                Thread pw = new Thread(delegate() { ParentWatchThread(parentPid); });
                pw.IsBackground = true;
                pw.Start();
            }

            Native.CoInitializeEx(IntPtr.Zero, 0); // STA

            TcpListener listener = null;
            TcpClient client = null;
            WasapiLoopback wasapi = null;
            int exitCode = 0;

            try
            {
                listener = new TcpListener(IPAddress.Loopback, tcpPort);
                listener.Start();
                int actualPort = ((IPEndPoint)listener.LocalEndpoint).Port;
                LogLine("AUDIO_PORT=" + actualPort.ToString(CultureInfo.InvariantCulture));

                // 先启动 WASAPI 开始采集并立即确定第 0 个采样的墙钟时刻 T0，
                // 在 TCP 被 ffmpeg 连入之前把 PCM 持续缓存到本地大环形队列（12 秒容量），
                // 这样插件可以先拿到精确 AUDIO_T0_US 再启动 ffmpeg，连上后从 T0 顺序吐流不丢样。
                wasapi = new WasapiLoopback();
                long qpcT0 = Stopwatch.GetTimestamp();
                long unixUsT0 = (long)((DateTime.UtcNow.Ticks - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).Ticks) / 10L);
                LogLine("AUDIO_T0_US=" + unixUsT0.ToString(CultureInfo.InvariantCulture));
                LogLine("AUDIO_T0_MS=" + (unixUsT0 / 1000L).ToString(CultureInfo.InvariantCulture));
                LogLine("AUDIO_READY rate=48000 channels=2 format=s16le");

                IAsyncResult ar = listener.BeginAcceptTcpClient(null, null);
                bool accepted = false;

                ShortRing ring = new ShortRing(48000 * 12); // 12 秒缓冲容量（约 2.3MB）
                List<short> drainList = new List<short>(8192);
                long emittedFrames = 0;
                long droppedFrames = 0;
                long lastStatAt = 0;
                int reconnects = 0;
                bool deviceBroken = false;
                DateTime lastReconnectTry = DateTime.UtcNow.AddSeconds(-5);

                while (!_quit)
                {
                    Thread.Sleep(2);

                    if (!accepted && ar.IsCompleted)
                    {
                        try
                        {
                            client = listener.EndAcceptTcpClient(ar);
                            client.NoDelay = true;
                            try { client.Client.Blocking = false; } catch { }
                            accepted = true;
                            LogLine("AUDIO_TCP_CONNECTED");
                        }
                        catch (Exception aex)
                        {
                            LogLine("AUDIO_ERROR accept failed: " + aex.Message);
                            break;
                        }
                    }

                    // 1. 从 WASAPI 拉取当前就绪数据进队列
                    if (wasapi != null && !deviceBroken)
                    {
                        drainList.Clear();
                        try
                        {
                            wasapi.DrainInto(drainList);
                            ring.Enqueue(drainList);
                        }
                        catch (Exception ex)
                        {
                            try { wasapi.HandleDeviceError(ex); } catch { }
                            deviceBroken = true;
                            lastReconnectTry = DateTime.UtcNow.AddSeconds(-1);
                            reconnects++;
                        }
                    }

                    // 若设备异常断开，每 1 秒尝试重连默认设备
                    if (deviceBroken || wasapi == null)
                    {
                        if ((DateTime.UtcNow - lastReconnectTry).TotalSeconds > 1.0)
                        {
                            lastReconnectTry = DateTime.UtcNow;
                            try
                            {
                                if (wasapi != null) { wasapi.Reopen(); }
                                else { wasapi = new WasapiLoopback(); }
                                deviceBroken = false;
                            }
                            catch (Exception rex)
                            {
                                LogLine("AUDIO_WARN reopen failed: " + rex.Message);
                                reconnects++;
                            }
                        }
                    }

                    // 环形队列积压上限：未连接时最多保留 10 秒，连接后最多保留 200ms（防延迟累积）
                    long maxQueueFrames = accepted ? (SAMPLE_RATE * 200 / 1000) : (SAMPLE_RATE * 10);
                    if (ring.CountFrames > maxQueueFrames)
                    {
                        long drop = ring.CountFrames - maxQueueFrames;
                        ring.DropOldestFrames(drop);
                        droppedFrames += drop;
                        emittedFrames += drop; // 被丢弃的旧帧在时间轴上跳过，保证后续样本时间与墙钟一致
                    }

                    // 2. 按 QPC 墙钟计算本时刻应发出的总采样帧数
                    double elapsedSec = (double)(Stopwatch.GetTimestamp() - qpcT0) / (double)Stopwatch.Frequency;
                    long targetFrames = (long)(elapsedSec * SAMPLE_RATE);

                    while (accepted && emittedFrames < targetFrames && !_quit)
                    {
                        int chunkFrames = (int)Math.Min(960, targetFrames - emittedFrames);
                        byte[] buf = new byte[chunkFrames * BYTES_PER_FRAME];
                        ring.PopFramesInto(buf, 0, chunkFrames);

                        int totalBytes = buf.Length;
                        int offset = 0;
                        bool blocked = false;
                        while (offset < totalBytes)
                        {
                            try
                            {
                                int n = client.Client.Send(buf, offset, totalBytes - offset, SocketFlags.None);
                                if (n <= 0) throw new SocketException(10054);
                                offset += n;
                            }
                            catch (SocketException sx)
                            {
                                if (sx.SocketErrorCode == SocketError.WouldBlock || sx.SocketErrorCode == SocketError.IOPending || sx.SocketErrorCode == SocketError.NoBufferSpaceAvailable)
                                {
                                    blocked = true;
                                    break;
                                }
                                throw;
                            }
                        }
                        if (offset < totalBytes)
                        {
                            droppedFrames += (totalBytes - offset) / BYTES_PER_FRAME;
                        }
                        emittedFrames += chunkFrames;
                        if (blocked) break;
                    }

                    long nowSec = (long)elapsedSec;
                    if (nowSec >= lastStatAt + 10)
                    {
                        lastStatAt = nowSec;
                        LogLine(string.Format(CultureInfo.InvariantCulture,
                            "AUDIO_STAT elapsedSec={0} emittedFrames={1} queueFrames={2} droppedFrames={3} reconnects={4}",
                            nowSec, emittedFrames, ring.CountFrames, droppedFrames, reconnects));
                    }
                }
            }
            catch (SocketException sx)
            {
                // ffmpeg 重启或正常关闭音频 TCP 端口时连接会断开，属于正常事件（退出码 0，不打成致命错误）
                LogLine("AUDIO_INFO tcp socket closed: " + sx.SocketErrorCode);
                if (!_quit) _quitReason = "tcp-disconnected";
                exitCode = 0;
            }
            catch (Exception ex)
            {
                LogLine("AUDIO_ERROR " + ex.GetType().Name + ": " + ex.Message);
                if (!_quit) exitCode = 1;
            }
            finally
            {
                try { if (wasapi != null) wasapi.Dispose(); } catch { }
                try { if (client != null) client.Close(); } catch { }
                try { if (listener != null) listener.Stop(); } catch { }
                LogLine("AUDIO_EXIT reason=" + _quitReason);
                CleanupGuardIfNeeded();
                Native.CoUninitialize();
            }
            return exitCode;
        }
    }
}
