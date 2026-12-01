// Default values of the Jellyfin 12.4 classes the fake stores. Properties left out here come
// from the schema (false, 0, "" or []); the constructor values that differ are spelled out.

import { type Obj, SCHEMAS, clone, defaultsFor } from './schema.ts';

export const FAKE_VERSION = '12.4.0';
export const FAKE_ASSEMBLY_VERSION = '12.4.0.0';
export const SERVER_ID = '4f6c1a0e9b2d4c7e8a5f3b1d2e6c9a07';
export const STABLE_REPO_NAME = 'Jellyfin Stable';
export const STABLE_REPO_URL = 'https://repo.jellyfin.org/files/plugin/manifest.json';
export const AUTH_PROVIDER = 'Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider';
export const RESET_PROVIDER = 'Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider';
export const USER_VIEWS = '/config/root/default';
export const BACKUP_DIR = '/config/data/backups';
export const MIN_DATE = '0001-01-01T00:00:00.000Z';
export const TICKS_PER_SECOND = 10_000_000;
export const TICKS_PER_HOUR = 3600 * TICKS_PER_SECOND;

function schemaDefaults(name: string): Obj {
  return defaultsFor({ $ref: `#/components/schemas/${name}` }) as Obj;
}

function metadataOptions(itemType: string, disabledMetadata: string[] = [], disabledImages: string[] = []): Obj {
  return {
    ItemType: itemType,
    DisabledMetadataSavers: [],
    LocalMetadataReaderOrder: [],
    DisabledMetadataFetchers: disabledMetadata,
    MetadataFetcherOrder: [],
    DisabledImageFetchers: disabledImages,
    ImageFetcherOrder: [],
  };
}

export const SERVER_CONFIG_DEFAULTS: Obj = {
  ...schemaDefaults('ServerConfiguration'),
  LogFileRetentionDays: 3,
  IsStartupWizardCompleted: false,
  EnableMetrics: false,
  EnableNormalizedItemByNameIds: true,
  IsPortAuthorized: true,
  QuickConnectAvailable: true,
  EnableCaseSensitiveItemIds: true,
  DisableLiveTvChannelUserDataName: true,
  MetadataPath: '',
  PreferredMetadataLanguage: 'en',
  MetadataCountryCode: 'US',
  SortReplaceCharacters: ['.', '+', '%'],
  SortRemoveCharacters: [',', '&', '-', '{', '}', "'"],
  SortRemoveWords: ['the', 'a', 'an'],
  MinResumePct: 5,
  MaxResumePct: 90,
  MinResumeDurationSeconds: 300,
  MinAudiobookResume: 5,
  MaxAudiobookResume: 5,
  InactiveSessionThreshold: 0,
  LibraryMonitorDelay: 60,
  LibraryUpdateDuration: 30,
  CacheSize: 400,
  ImageSavingConvention: 'Legacy',
  MetadataOptions: [
    metadataOptions('Book'),
    metadataOptions('Movie'),
    metadataOptions('MusicVideo', ['The Open Movie Database'], ['The Open Movie Database']),
    metadataOptions('Series'),
    metadataOptions('MusicAlbum', ['TheAudioDB']),
    metadataOptions('MusicArtist', ['TheAudioDB']),
    metadataOptions('BoxSet'),
    metadataOptions('Season'),
    metadataOptions('Episode'),
    metadataOptions('Person'),
  ],
  SkipDeserializationForBasicTypes: true,
  ServerName: '',
  UICulture: 'en-US',
  SaveMetadataHidden: false,
  ContentTypes: [],
  RemoteClientBitrateLimit: 0,
  EnableFolderView: false,
  EnableGroupingMoviesIntoCollections: false,
  EnableGroupingShowsIntoCollections: false,
  DisplaySpecialsWithinSeasons: true,
  CodecsUsed: [],
  PluginRepositories: [],
  EnableExternalContentInSuggestions: true,
  ImageExtractionTimeoutMs: 0,
  PathSubstitutions: [],
  EnableSlowResponseWarning: true,
  SlowResponseThresholdMs: 500,
  CorsHosts: ['*'],
  ActivityLogRetentionDays: 30,
  LibraryScanFanoutConcurrency: 0,
  LibraryMetadataRefreshConcurrency: 0,
  AllowClientLogUpload: true,
  DummyChapterDuration: 0,
  ChapterImageResolution: 'MatchSource',
  ParallelImageEncodingLimit: 0,
  CastReceiverApplications: [
    { Id: 'F007D354', Name: 'Stable' },
    { Id: '6F511C87', Name: 'Unstable' },
  ],
  TrickplayOptions: {
    EnableHwAcceleration: false,
    EnableHwEncoding: false,
    EnableKeyFrameOnlyExtraction: false,
    ScanBehavior: 'NonBlocking',
    ProcessPriority: 'BelowNormal',
    Interval: 10000,
    WidthResolutions: [320],
    TileWidth: 10,
    TileHeight: 10,
    Qscale: 4,
    JpegQuality: 90,
    ProcessThreads: 1,
  },
  EnableLegacyAuthorization: false,
};

/** Named configurations served by /System/Configuration/{key}. */
export const NAMED_SCHEMAS: Record<string, string> = {
  branding: 'BrandingOptionsDto',
  encoding: 'EncodingOptions',
  network: 'NetworkConfiguration',
  metadata: 'MetadataConfiguration',
  xbmcmetadata: 'XbmcMetadataOptions',
};

const NAMED_OVERRIDES: Record<string, Obj> = {
  branding: { SplashscreenEnabled: false },
  encoding: {
    EncodingThreadCount: -1,
    EnableFallbackFont: false,
    EnableAudioVbr: false,
    DownMixAudioBoost: 2,
    DownMixStereoAlgorithm: 'None',
    MaxMuxingQueueSize: 2048,
    EnableThrottling: false,
    ThrottleDelaySeconds: 180,
    EnableSegmentDeletion: false,
    SegmentKeepSeconds: 720,
    HardwareAccelerationType: 'none',
    EncoderAppPathDisplay: '/usr/lib/jellyfin-ffmpeg/ffmpeg',
    VaapiDevice: '/dev/dri/renderD128',
    QsvDevice: '',
    EnableTonemapping: false,
    EnableVppTonemapping: false,
    EnableVideoToolboxTonemapping: false,
    TonemappingAlgorithm: 'bt2390',
    TonemappingMode: 'auto',
    TonemappingRange: 'auto',
    TonemappingDesat: 0,
    TonemappingPeak: 100,
    TonemappingParam: 0,
    VppTonemappingBrightness: 16,
    VppTonemappingContrast: 1,
    H264Crf: 23,
    H265Crf: 28,
    EncoderPreset: 'auto',
    DeinterlaceDoubleRate: false,
    DeinterlaceMethod: 'yadif',
    EnableDecodingColorDepth10Hevc: true,
    EnableDecodingColorDepth10Vp9: true,
    EnableDecodingColorDepth10HevcRext: false,
    EnableDecodingColorDepth12HevcRext: false,
    EnableEnhancedNvdecDecoder: true,
    PreferSystemNativeHwDecoder: true,
    EnableIntelLowPowerH264HwEncoder: false,
    EnableIntelLowPowerHevcHwEncoder: false,
    EnableHardwareEncoding: true,
    AllowHevcEncoding: false,
    AllowAv1Encoding: false,
    EnableSubtitleExtraction: true,
    SubtitleExtractionTimeoutMinutes: 30,
    HardwareDecodingCodecs: ['h264', 'vc1'],
    AllowOnDemandMetadataBasedKeyframeExtractionForExtensions: ['mkv'],
    HlsAudioSeekStrategy: 'TrimCopiedAudio',
  },
  network: {
    BaseUrl: '',
    EnableHttps: false,
    RequireHttps: false,
    CertificatePath: '',
    CertificatePassword: '',
    InternalHttpPort: 8096,
    InternalHttpsPort: 8920,
    PublicHttpPort: 8096,
    PublicHttpsPort: 8920,
    AutoDiscovery: true,
    EnableUPnP: false,
    EnableIPv4: true,
    EnableIPv6: false,
    EnableRemoteAccess: true,
    LocalNetworkSubnets: [],
    LocalNetworkAddresses: [],
    KnownProxies: [],
    IgnoreVirtualInterfaces: true,
    VirtualInterfaceNames: ['veth'],
    EnablePublishedServerUriByRequest: false,
    PublishedServerUriBySubnet: [],
    RemoteIPFilter: [],
    IsRemoteIPFilterBlacklist: false,
  },
  metadata: { UseFileCreationTimeForDateAdded: true },
  xbmcmetadata: {
    ReleaseDateFormat: 'yyyy-MM-dd',
    SaveImagePathsInNfo: true,
    EnablePathSubstitution: true,
    EnableExtraThumbsDuplication: false,
  },
};

export const NAMED_DEFAULTS: Record<string, Obj> = Object.fromEntries(
  Object.entries(NAMED_SCHEMAS).map(([key, schema]) => [key, { ...schemaDefaults(schema), ...NAMED_OVERRIDES[key] }]),
);

/** Values a UserPolicy gets from its constructor (MVC fills these for missing properties). */
export const USER_POLICY_CLASS_DEFAULTS: Obj = {
  IsAdministrator: false,
  IsHidden: true,
  EnableCollectionManagement: false,
  EnableSubtitleManagement: false,
  EnableLyricManagement: false,
  IsDisabled: false,
  BlockedTags: [],
  AllowedTags: [],
  EnableUserPreferenceAccess: true,
  AccessSchedules: [],
  BlockUnratedItems: [],
  EnableRemoteControlOfOtherUsers: false,
  EnableSharedDeviceControl: true,
  EnableRemoteAccess: true,
  EnableLiveTvManagement: true,
  EnableLiveTvAccess: true,
  EnableMediaPlayback: true,
  EnableAudioPlaybackTranscoding: true,
  EnableVideoPlaybackTranscoding: true,
  EnablePlaybackRemuxing: true,
  ForceRemoteSourceTranscoding: false,
  EnableContentDeletion: false,
  EnableContentDeletionFromFolders: [],
  EnableContentDownloading: true,
  EnableSyncTranscoding: true,
  EnableMediaConversion: true,
  EnabledDevices: [],
  EnableAllDevices: true,
  EnabledChannels: [],
  EnableAllChannels: true,
  EnabledFolders: [],
  EnableAllFolders: true,
  InvalidLoginAttemptCount: 0,
  LoginAttemptsBeforeLockout: -1,
  MaxActiveSessions: 0,
  EnablePublicSharing: true,
  BlockedMediaFolders: [],
  BlockedChannels: [],
  RemoteClientBitrateLimit: 0,
  SyncPlayAccess: 'CreateAndJoinGroups',
};

/** The policy UserManager gives a new user. */
export const NEW_USER_POLICY: Obj = {
  ...USER_POLICY_CLASS_DEFAULTS,
  AuthenticationProviderId: AUTH_PROVIDER,
  PasswordResetProviderId: RESET_PROVIDER,
};

export const USER_CONFIGURATION_DEFAULTS: Obj = {
  PlayDefaultAudioTrack: true,
  DisplayMissingEpisodes: false,
  GroupedFolders: [],
  SubtitleMode: 'Default',
  DisplayCollectionsView: false,
  EnableLocalPassword: false,
  OrderedViews: [],
  LatestItemsExcludes: [],
  MyMediaExcludes: [],
  HidePlayedInLatest: true,
  RememberAudioSelections: true,
  RememberSubtitleSelections: true,
  EnableNextEpisodeAutoPlay: true,
};

export const LIBRARY_OPTIONS_DEFAULTS: Obj = {
  Enabled: true,
  EnablePhotos: true,
  EnableRealtimeMonitor: false,
  EnableLUFSScan: true,
  EnableChapterImageExtraction: false,
  ExtractChapterImagesDuringLibraryScan: false,
  EnableTrickplayImageExtraction: false,
  ExtractTrickplayImagesDuringLibraryScan: false,
  PathInfos: [],
  SaveLocalMetadata: false,
  EnableInternetProviders: false,
  EnableAutomaticSeriesGrouping: true,
  EnableEmbeddedTitles: false,
  EnableEmbeddedExtrasTitles: false,
  EnableEmbeddedEpisodeInfos: false,
  AutomaticRefreshIntervalDays: 0,
  SeasonZeroDisplayName: 'Specials',
  DisabledLocalMetadataReaders: [],
  DisabledSubtitleFetchers: [],
  SubtitleFetcherOrder: [],
  DisabledMediaSegmentProviders: [],
  MediaSegmentProviderOrder: [],
  SkipSubtitlesIfEmbeddedSubtitlesPresent: false,
  SkipSubtitlesIfAudioTrackMatches: true,
  RequirePerfectSubtitleMatch: true,
  SaveSubtitlesWithMedia: true,
  SaveLyricsWithMedia: false,
  SaveTrickplayWithMedia: false,
  DisabledLyricFetchers: [],
  LyricFetcherOrder: [],
  PreferNonstandardArtistsTag: false,
  UseCustomTagDelimiters: false,
  CustomTagDelimiters: ['/', '|', ';', '\\'],
  DelimiterWhitelist: [],
  AutomaticallyAddToCollection: false,
  AllowEmbeddedSubtitles: 'AllowAll',
  TypeOptions: [],
};

export const BACKUP_OPTIONS_DEFAULTS: Obj = { Metadata: false, Trickplay: false, Subtitles: false, Database: true };
export const REPOSITORY_DEFAULTS: Obj = { Enabled: true };

export interface BundledPlugin {
  Id: string;
  Name: string;
  Description: string;
  Defaults: Obj;
}

/** Plugins compiled into Jellyfin: they cannot be uninstalled, disabled or enabled. */
export const BUNDLED_PLUGINS: BundledPlugin[] = [
  {
    Id: 'b8715ed16c4745289ad3f72deb539cd4',
    Name: 'TMDb',
    Description: 'Get metadata for movies and other video content from TheMovieDb.',
    Defaults: {
      TmdbApiKey: '',
      IncludeAdult: false,
      ExcludeTagsSeries: false,
      ExcludeTagsMovies: false,
      ImportSeasonName: false,
      MaxCastMembers: 15,
      HideMissingCastMembers: false,
      HideMissingCrewMembers: false,
      PosterSize: '',
      BackdropSize: '',
      LogoSize: '',
      ProfileSize: '',
      StillSize: '',
    },
  },
  {
    Id: '8c95c4d2e50c4fb0a4f36c06ff0f9a1a',
    Name: 'MusicBrainz',
    Description: 'Get artist and album metadata from any MusicBrainz server.',
    Defaults: { Server: 'https://musicbrainz.org', RateLimit: 1, ReplaceArtistName: false },
  },
  {
    Id: 'a628c0dafac54c7e9d1a7134223f14c8',
    Name: 'OMDb',
    Description: 'Get metadata for movies and other video content from OMDb.',
    Defaults: { CastAndCrew: false },
  },
  {
    Id: '872a78491171458da6fb3de3d442ad30',
    Name: 'Studio Images',
    Description: 'Get artwork for studios from any Jellyfin-compatible repository.',
    Defaults: { RepositoryUrl: 'https://raw.github.com/jellyfin/emby-artwork/master/studios' },
  },
  {
    Id: 'a629c0dafac54c7e931a7174223f14c8',
    Name: 'AudioDB',
    Description: 'Get artist and album metadata or images from AudioDB.',
    Defaults: { ReplaceAlbumName: false },
  },
];

export interface CatalogVersion {
  version: string;
  changelog: string;
  targetAbi: string;
  timestamp: string;
}

export interface CatalogPackage {
  name: string;
  guid: string;
  category: string;
  overview: string;
  owner: string;
  versions: CatalogVersion[];
}

/** The plugin catalog the fake serves for the stable repository URL. */
export const CATALOG: CatalogPackage[] = [
  {
    name: 'E2E Test Plugin',
    guid: 'e2e0f1a2b3c4d5e6f708192a3b4c5d6e',
    category: 'General',
    overview: 'A plugin that exists only in the fake Jellyfin.',
    owner: 'jellyfin',
    versions: [
      { version: '1.2.0.0', changelog: 'Needs a newer server.', targetAbi: '12.5.0.0', timestamp: '2026-11-01T00:00:00Z' },
      { version: '1.1.0.0', changelog: 'Second release.', targetAbi: '12.4.0.0', timestamp: '2026-10-01T00:00:00Z' },
      { version: '1.0.0.0', changelog: 'First release.', targetAbi: '12.4.0.0', timestamp: '2026-09-01T00:00:00Z' },
    ],
  },
  {
    name: 'Kodi Sync Queue',
    guid: '771e19d653854cafb35c28a0e865cf63',
    category: 'General',
    overview: 'Helps Kodi clients stay in sync with the library.',
    owner: 'jellyfin',
    versions: [{ version: '14.0.0.0', changelog: 'Rebuilt for 12.4.', targetAbi: '12.4.0.0', timestamp: '2026-08-01T00:00:00Z' }],
  },
  {
    name: 'Playback Reporting',
    guid: '5c53438191a34cb5b8a1f2f8e4a2c1d3',
    category: 'General',
    overview: 'Collects and shows playback statistics.',
    owner: 'jellyfin',
    versions: [{ version: '17.0.0.0', changelog: 'Rebuilt for 12.4.', targetAbi: '12.4.0.0', timestamp: '2026-08-15T00:00:00Z' }],
  },
  {
    name: 'Open Subtitles',
    guid: '4b9ed42f5d1f4b3e9a7c8d6e5f4a3b2c',
    category: 'Subtitles',
    overview: 'Download subtitles from opensubtitles.com.',
    owner: 'jellyfin',
    versions: [{ version: '21.0.0.0', changelog: 'Rebuilt for 12.4.', targetAbi: '12.4.0.0', timestamp: '2026-07-20T00:00:00Z' }],
  },
];

/** Url stands for settings like an addon address, which can have a secret inside. */
export const INSTALLED_PLUGIN_DEFAULTS: Obj = { Enabled: true, Greeting: 'hello', Url: '' };

/** Scheduled tasks the fake knows; Id is the MD5 of the key, as in Jellyfin. */
export const TASK_DEFINITIONS: Array<{
  Key: string;
  Name: string;
  Category: string;
  Description: string;
  IsHidden: boolean;
  Triggers: Obj[];
  Completed?: boolean;
}> = [
  {
    Key: 'RefreshLibrary',
    Name: 'Scan Media Library',
    Category: 'Library',
    Description: 'Scans your media library for new files and refreshes metadata.',
    IsHidden: false,
    Triggers: [{ Type: 'IntervalTrigger', IntervalTicks: 12 * TICKS_PER_HOUR }],
  },
  {
    Key: 'DeleteCacheFiles',
    Name: 'Clean Cache Directory',
    Category: 'Maintenance',
    Description: 'Deletes cache files no longer needed by the system.',
    IsHidden: false,
    Triggers: [{ Type: 'IntervalTrigger', IntervalTicks: 24 * TICKS_PER_HOUR }],
  },
  {
    Key: 'CleanLogFiles',
    Name: 'Clean Log Directory',
    Category: 'Maintenance',
    Description: 'Deletes log files that are more than 3 days old.',
    IsHidden: false,
    Triggers: [{ Type: 'IntervalTrigger', IntervalTicks: 24 * TICKS_PER_HOUR }],
  },
  {
    Key: 'RefreshChapterImages',
    Name: 'Extract Chapter Images',
    Category: 'Library',
    Description: 'Creates thumbnails for videos that have chapters.',
    IsHidden: false,
    Triggers: [{ Type: 'DailyTrigger', TimeOfDayTicks: 2 * TICKS_PER_HOUR, MaxRuntimeTicks: 4 * TICKS_PER_HOUR }],
  },
  {
    Key: 'PluginUpdates',
    Name: 'Update Plugins',
    Category: 'Application',
    Description: 'Downloads and installs updates for plugins that are configured to update automatically.',
    IsHidden: false,
    Triggers: [{ Type: 'StartupTrigger' }, { Type: 'IntervalTrigger', IntervalTicks: 24 * TICKS_PER_HOUR }],
    Completed: true,
  },
  {
    Key: 'DeleteTranscodeFiles',
    Name: 'Clean Transcode Directory',
    Category: 'Maintenance',
    Description: 'Deletes transcode files more than one day old.',
    IsHidden: true,
    Triggers: [{ Type: 'StartupTrigger' }, { Type: 'IntervalTrigger', IntervalTicks: 24 * TICKS_PER_HOUR }],
  },
];

/** Which defaults to check against which schema when the fake starts. */
export function defaultsToCheck(): Array<[string, string, Obj]> {
  return [
    ['ServerConfiguration', 'SERVER_CONFIG_DEFAULTS', SERVER_CONFIG_DEFAULTS],
    ['UserPolicy', 'NEW_USER_POLICY', NEW_USER_POLICY],
    ['UserConfiguration', 'USER_CONFIGURATION_DEFAULTS', USER_CONFIGURATION_DEFAULTS],
    ['LibraryOptions', 'LIBRARY_OPTIONS_DEFAULTS', LIBRARY_OPTIONS_DEFAULTS],
    ['BackupOptionsDto', 'BACKUP_OPTIONS_DEFAULTS', BACKUP_OPTIONS_DEFAULTS],
    ...Object.entries(NAMED_SCHEMAS).map(
      ([key, schema]): [string, string, Obj] => [schema, `NAMED_DEFAULTS.${key}`, clone(NAMED_DEFAULTS[key] ?? {})],
    ),
  ];
}

export function schemaExists(name: string): boolean {
  return SCHEMAS[name] !== undefined;
}
