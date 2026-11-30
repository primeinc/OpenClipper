# Exercise the real native consent modal on the isolated Windows test runner.
param([Parameter(Mandatory=$true)][int]$TargetPid,
      [Parameter(Mandatory=$true)][string]$Title,
      [Parameter(Mandatory=$true)][ValidateSet('OK','Cancel')][string]$Choice)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$scope = [System.Windows.Automation.TreeScope]
$el = [System.Windows.Automation.AutomationElement]
$pidCondition = [System.Windows.Automation.PropertyCondition]::new($el::ProcessIdProperty, $TargetPid)
$titleCondition = [System.Windows.Automation.PropertyCondition]::new($el::NameProperty, $Title)
$windowCondition = [System.Windows.Automation.AndCondition]::new($pidCondition,$titleCondition)
$buttonName = [System.Windows.Automation.PropertyCondition]::new($el::NameProperty,$Choice)
$buttonType = [System.Windows.Automation.PropertyCondition]::new($el::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button)
$buttonCondition = [System.Windows.Automation.AndCondition]::new($buttonName,$buttonType)
$deadline = [DateTime]::UtcNow.AddSeconds(20)
do {
  try {
    $windows = $root.FindAll($scope::Children,$pidCondition)
    foreach ($window in $windows) {
      $dialog = if ($window.Current.Name -eq $Title) { $window } else { $window.FindFirst($scope::Descendants,$windowCondition) }
      if ($dialog) {
        $button = $dialog.FindFirst($scope::Descendants,$buttonCondition)
        if ($button -and $button.Current.IsEnabled) {
          $invoke = $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          $invoke.Invoke()
          Write-Output "Native dialog '$Title': $Choice"
          exit 0
        }
      }
    }
  } catch [System.Windows.Automation.ElementNotAvailableException] {}
  Start-Sleep -Milliseconds 150
} while ([DateTime]::UtcNow -lt $deadline)
throw "Expected native dialog '$Title' with '$Choice' for process $TargetPid was not found."
