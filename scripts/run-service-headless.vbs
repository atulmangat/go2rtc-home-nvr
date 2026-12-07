' Launches a MiCameras service (go2rtc | proxy | backup) completely headless (zero console window).
If WScript.Arguments.Count < 1 Then WScript.Quit 1
svc = WScript.Arguments(0)
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & root & "\start-service.ps1"" -Service " & svc, 0, False
