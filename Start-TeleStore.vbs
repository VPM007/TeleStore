' TeleStore Silent Background Launcher
' Starts the Node.js daemon with zero console window + native Windows System Tray icon.
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)

' Start server.js hidden in background
shell.CurrentDirectory = appDir
shell.Run "cmd /c node """ & appDir & "\server.js""", 0, False

' Start lightweight Windows System Tray icon hidden
WScript.Sleep 900
shell.Run "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & appDir & "\Tray-TeleStore.ps1""", 0, False
