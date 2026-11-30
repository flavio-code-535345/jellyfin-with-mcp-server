// The subset of Jellyfin 12.x DTOs and enums the purpose-built tools use.
// Everything else is reachable untyped through the api_* tools.

export const BASE_ITEM_KINDS = [
  'AggregateFolder', 'Audio', 'AudioBook', 'BasePluginFolder', 'Book', 'BoxSet', 'Channel', 'ChannelFolderItem',
  'CollectionFolder', 'Episode', 'Folder', 'Genre', 'ManualPlaylistsFolder', 'Movie', 'LiveTvChannel',
  'LiveTvProgram', 'MusicAlbum', 'MusicArtist', 'MusicGenre', 'MusicVideo', 'Person', 'Photo', 'PhotoAlbum',
  'Playlist', 'PlaylistsFolder', 'Program', 'Recording', 'Season', 'Series', 'Studio', 'Trailer', 'TvChannel',
  'TvProgram', 'UserRootFolder', 'UserView', 'Video', 'Year',
] as const;

export const ITEM_FIELDS = [
  'AirTime', 'CanDelete', 'CanDownload', 'ChannelInfo', 'Chapters', 'Trickplay', 'ChildCount',
  'CumulativeRunTimeTicks', 'CustomRating', 'DateCreated', 'DateLastMediaAdded', 'DisplayPreferencesId', 'Etag',
  'ExternalUrls', 'Genres', 'ItemCounts', 'MediaSourceCount', 'MediaSources', 'OriginalTitle', 'Overview',
  'ParentId', 'Path', 'People', 'PlayAccess', 'ProductionLocations', 'ProviderIds', 'PrimaryImageAspectRatio',
  'RecursiveItemCount', 'Settings', 'SeriesStudio', 'SortName', 'SpecialEpisodeNumbers', 'Studios', 'Taglines',
  'Tags', 'RemoteTrailers', 'MediaStreams', 'SeasonUserData', 'DateLastRefreshed', 'DateLastSaved',
  'RefreshState', 'ChannelImage', 'EnableMediaSourceDisplay', 'Width', 'Height', 'ExtraIds', 'LocalTrailerCount',
  'IsHD', 'SpecialFeatureCount',
] as const;

export const ITEM_FILTERS = [
  'IsFolder', 'IsNotFolder', 'IsUnplayed', 'IsPlayed', 'IsFavorite', 'IsResumable', 'Likes', 'Dislikes',
  'IsFavoriteOrLikes',
] as const;

export const ITEM_SORT_BY = [
  'Default', 'AiredEpisodeOrder', 'Album', 'AlbumArtist', 'Artist', 'DateCreated', 'OfficialRating', 'DatePlayed',
  'PremiereDate', 'StartDate', 'SortName', 'Name', 'Random', 'Runtime', 'CommunityRating', 'ProductionYear',
  'PlayCount', 'CriticRating', 'IsFolder', 'IsUnplayed', 'IsPlayed', 'SeriesSortName', 'VideoBitRate', 'AirTime',
  'Studio', 'IsFavoriteOrLiked', 'DateLastContentAdded', 'SeriesDatePlayed', 'ParentIndexNumber', 'IndexNumber',
] as const;

export const COLLECTION_TYPES = [
  'movies', 'tvshows', 'music', 'musicvideos', 'homevideos', 'boxsets', 'books', 'mixed',
] as const;

export const METADATA_REFRESH_MODES = ['None', 'ValidationOnly', 'Default', 'FullRefresh'] as const;

export const TASK_TRIGGER_TYPES = ['DailyTrigger', 'WeeklyTrigger', 'IntervalTrigger', 'StartupTrigger'] as const;

export const DAYS_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export const ACTIVITY_SEVERITIES = ['Trace', 'Debug', 'Information', 'Warning', 'Error', 'Critical'] as const;

/** Item types that support "Identify" (remote metadata search). */
export const REMOTE_SEARCH_TYPES: Record<string, string> = {
  Movie: 'Movie',
  Series: 'Series',
  MusicAlbum: 'MusicAlbum',
  MusicArtist: 'MusicArtist',
  MusicVideo: 'MusicVideo',
  BoxSet: 'BoxSet',
  Book: 'Book',
  AudioBook: 'Book',
  Trailer: 'Trailer',
  Person: 'Person',
};

export interface PublicSystemInfo {
  LocalAddress?: string;
  ServerName?: string;
  Version?: string;
  ProductName?: string;
  OperatingSystem?: string;
  Id?: string;
  StartupWizardCompleted?: boolean;
}

export interface InstallationInfo {
  Guid?: string;
  Name?: string;
  Version?: string;
}

export interface SystemInfo extends PublicSystemInfo {
  OperatingSystemDisplayName?: string;
  HasPendingRestart?: boolean;
  IsShuttingDown?: boolean;
  SupportsLibraryMonitor?: boolean;
  WebSocketPortNumber?: number;
  CompletedInstallations?: InstallationInfo[];
  CanSelfRestart?: boolean;
  ProgramDataPath?: string;
  WebPath?: string;
  CachePath?: string;
  LogPath?: string;
  TranscodingTempPath?: string;
  HasUpdateAvailable?: boolean;
  EncoderLocation?: string;
  SystemArchitecture?: string;
}

export interface UserPolicy {
  IsAdministrator?: boolean;
  IsDisabled?: boolean;
  IsHidden?: boolean;
  EnableAllFolders?: boolean;
  EnabledFolders?: string[];
  [key: string]: unknown;
}

export interface UserDto {
  Id: string;
  Name?: string;
  HasPassword?: boolean;
  HasConfiguredPassword?: boolean;
  LastLoginDate?: string;
  LastActivityDate?: string;
  Policy?: UserPolicy;
  Configuration?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AuthenticationResult {
  User?: UserDto;
  AccessToken?: string;
  ServerId?: string;
}

export interface AuthenticationInfo {
  Id?: number;
  AccessToken?: string;
  AppName?: string;
  DateCreated?: string;
  DateRevoked?: string | null;
  DateLastActivity?: string;
  UserName?: string | null;
  DeviceName?: string | null;
}

export interface QueryResult<T> {
  Items?: T[];
  TotalRecordCount?: number;
  StartIndex?: number;
}

export interface VirtualFolderInfo {
  Name?: string;
  Locations?: string[];
  CollectionType?: string;
  LibraryOptions?: Record<string, unknown>;
  ItemId?: string;
  PrimaryImageItemId?: string;
  RefreshProgress?: number | null;
  RefreshStatus?: string | null;
}

export interface TaskResult {
  StartTimeUtc?: string;
  EndTimeUtc?: string;
  Status?: string;
  Name?: string;
  Key?: string;
  Id?: string;
  ErrorMessage?: string | null;
  LongErrorMessage?: string | null;
}

export interface TaskTriggerInfo {
  Type?: string;
  TimeOfDayTicks?: number | null;
  IntervalTicks?: number | null;
  DayOfWeek?: string;
  MaxRuntimeTicks?: number | null;
}

export interface TaskInfo {
  Name?: string;
  State?: string;
  CurrentProgressPercentage?: number | null;
  Id?: string;
  LastExecutionResult?: TaskResult | null;
  Triggers?: TaskTriggerInfo[];
  Description?: string;
  Category?: string;
  IsHidden?: boolean;
  Key?: string;
}

export interface PluginInfo {
  Name?: string;
  Version?: string;
  ConfigurationFileName?: string | null;
  Description?: string;
  Id?: string;
  CanUninstall?: boolean;
  HasImage?: boolean;
  Status?: string;
}

export interface VersionInfo {
  version?: string;
  VersionNumber?: string;
  changelog?: string | null;
  targetAbi?: string | null;
  sourceUrl?: string | null;
  timestamp?: string | null;
  repositoryName?: string;
  repositoryUrl?: string;
}

export interface PackageInfo {
  name?: string;
  description?: string;
  overview?: string;
  owner?: string;
  category?: string;
  guid?: string;
  versions?: VersionInfo[];
  imageUrl?: string | null;
}

export interface RepositoryInfo {
  Name?: string | null;
  Url?: string | null;
  Enabled?: boolean;
}

export interface BaseItemDto {
  Id?: string;
  Name?: string;
  Type?: string;
  Path?: string;
  ParentId?: string;
  ProductionYear?: number;
  [key: string]: unknown;
}

export interface LogFile {
  Name: string;
  Size?: number;
  DateCreated?: string;
  DateModified?: string;
}

export interface ActivityLogEntry {
  Id?: number;
  Name?: string;
  Overview?: string | null;
  ShortOverview?: string | null;
  Type?: string;
  ItemId?: string | null;
  Date?: string;
  UserId?: string;
  Severity?: string;
}

export interface FolderStorageDto {
  Path?: string;
  FreeSpace?: number;
  UsedSpace?: number;
  StorageType?: string | null;
  DeviceId?: string | null;
}

export interface SystemStorageDto {
  ProgramDataFolder?: FolderStorageDto;
  WebFolder?: FolderStorageDto;
  ImageCacheFolder?: FolderStorageDto;
  CacheFolder?: FolderStorageDto;
  LogFolder?: FolderStorageDto;
  InternalMetadataFolder?: FolderStorageDto;
  TranscodingTempFolder?: FolderStorageDto;
  Libraries?: Array<{ Id?: string; Name?: string; Folders?: FolderStorageDto[] }>;
}

export interface FileSystemEntryInfo {
  Name?: string;
  Path?: string;
  Type?: string;
}

export interface BackupManifestDto {
  ServerVersion?: string;
  BackupEngineVersion?: string;
  DateCreated?: string;
  Path?: string;
  Options?: { Metadata?: boolean; Trickplay?: boolean; Subtitles?: boolean; Database?: boolean };
}

export interface RemoteSearchResult {
  Name?: string;
  ProviderIds?: Record<string, string>;
  ProductionYear?: number;
  PremiereDate?: string;
  ImageUrl?: string;
  SearchProviderName?: string;
  Overview?: string;
  [key: string]: unknown;
}

export interface SessionInfoDto {
  Id?: string;
  UserId?: string;
  UserName?: string;
  Client?: string;
  DeviceName?: string;
  ApplicationVersion?: string;
  RemoteEndPoint?: string;
  LastActivityDate?: string;
  IsActive?: boolean;
  NowPlayingItem?: BaseItemDto;
  PlayState?: { PositionTicks?: number; IsPaused?: boolean; PlayMethod?: string };
  TranscodingInfo?: {
    VideoCodec?: string;
    AudioCodec?: string;
    Container?: string;
    IsVideoDirect?: boolean;
    IsAudioDirect?: boolean;
    Bitrate?: number;
    TranscodeReasons?: string[];
  };
}
