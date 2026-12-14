Pod::Spec.new do |s|
  s.name = 'OrcaWindowControlsInset'
  s.version = '0.0.1'
  s.summary = 'Keeps app content clear of the iPadOS window controls'
  s.description = s.summary
  s.license = { :type => 'MIT' }
  s.author = 'Orca'
  s.homepage = 'https://github.com/High-Risk-Org-Space/custom-orca'
  s.source = { :git => 'https://github.com/High-Risk-Org-Space/custom-orca.git' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
end
