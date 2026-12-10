Set sh = CreateObject("WScript.Shell")
scriptPath = sh.ExpandEnvironmentStrings("%USERPROFILE%\.claude-heartbeat\heartbeat.ps1")
sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & scriptPath & """", 0, False
