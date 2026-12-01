using System.Net;
using RedirectionVerifier;
using Xunit;

namespace GitHub.UnitTests;

public class RedirectTargetVerifierTests
{
    [Fact]
    public async Task WriteResultsAsyncReturnsTrueForValidLearnUrlPath()
    {
        string redirectionFilePath = await CreateRedirectionFileAsync("/dotnet");
        try
        {
            using var writer = new StringWriter();
            bool result = await RedirectTargetVerifier.WriteResultsAsync(
                writer,
                redirectionFilePath,
                _ => Task.FromResult<HttpStatusCode?>(HttpStatusCode.OK));

            Assert.True(result);
        }
        finally
        {
            File.Delete(redirectionFilePath);
        }
    }

    [Fact]
    public async Task WriteResultsAsyncSkipsNonLearnUrlTargets()
    {
        string redirectionFilePath = await CreateRedirectionFileAsync("not-a-valid-url");
        bool statusProviderCalled = false;

        try
        {
            using var writer = new StringWriter();
            bool result = await RedirectTargetVerifier.WriteResultsAsync(
                writer,
                redirectionFilePath,
                _ =>
                {
                    statusProviderCalled = true;
                    return Task.FromResult<HttpStatusCode?>(HttpStatusCode.OK);
                });

            Assert.True(result);
            Assert.False(statusProviderCalled);
        }
        finally
        {
            File.Delete(redirectionFilePath);
        }
    }

    [Fact]
    public async Task WriteResultsAsyncReturnsFalseFor404Url()
    {
        string redirectionFilePath = await CreateRedirectionFileAsync("/missing");
        try
        {
            using var writer = new StringWriter();
            bool result = await RedirectTargetVerifier.WriteResultsAsync(
                writer,
                redirectionFilePath,
                _ => Task.FromResult<HttpStatusCode?>(HttpStatusCode.NotFound));

            Assert.False(result);
            string output = writer.ToString();
            Assert.Contains("returns 404", output, StringComparison.Ordinal);
            Assert.Contains(Path.GetFileName(redirectionFilePath), output, StringComparison.Ordinal);
            Assert.Contains(",line=5::Redirect target returns 404", output, StringComparison.Ordinal);
        }
        finally
        {
            File.Delete(redirectionFilePath);
        }
    }

    [Fact]
    public async Task WriteResultsAsyncReturnsFalseWhenLearnUrlCannotBeVerified()
    {
        string redirectionFilePath = await CreateRedirectionFileAsync("/dotnet");

        try
        {
            using var writer = new StringWriter();
            bool result = await RedirectTargetVerifier.WriteResultsAsync(
                writer,
                redirectionFilePath,
                _ => Task.FromResult<HttpStatusCode?>(null));

            Assert.False(result);
            Assert.Contains("Unable to verify 'redirect_url'", writer.ToString(), StringComparison.Ordinal);
            Assert.Contains(",line=5::Unable to verify 'redirect_url'", writer.ToString(), StringComparison.Ordinal);
        }
        finally
        {
            File.Delete(redirectionFilePath);
        }
    }

    [Fact]
    public async Task WriteResultsAsyncReturnsTrueFor404UrlWhenTargetIsNewlyIntroduced()
    {
        string redirectionFilePath = await CreateRedirectionFileAsync("/dotnet/new-file?view=net-10.0#heading");

        try
        {
            using var writer = new StringWriter();
            bool result = await RedirectTargetVerifier.WriteResultsAsync(
                writer,
                redirectionFilePath,
                _ => Task.FromResult<HttpStatusCode?>(HttpStatusCode.NotFound),
                new HashSet<string>(["docs/new-file.md"], StringComparer.OrdinalIgnoreCase));

            Assert.True(result);
            Assert.DoesNotContain("returns 404", writer.ToString(), StringComparison.Ordinal);
        }
        finally
        {
            File.Delete(redirectionFilePath);
        }
    }

    [Theory]
    [InlineData("/dotnet/csharp/fundamentals/classes", "docs/csharp/fundamentals/classes/index.md", true)]
    [InlineData("/dotnet/csharp/fundamentals/classes/", "docs/csharp/fundamentals/classes/index.yml", true)]
    [InlineData("/dotnet/csharp/fundamentals/classes?view=net-10.0#heading", "docs/csharp/fundamentals/classes/index.yml", true)]
    [InlineData("/dotnet/csharp/fundamentals/classes", "docs/csharp/fundamentals/other/index.md", false)]
    [InlineData("/dotnet/csharp/fundamentals/classes", "docs/csharp/fundamentals/classes/nested/index.md", false)]
    [InlineData("/dotnet/../classes", "classes/index.md", false)]
    public async Task WriteResultsAsyncChecksNewlyIntroducedIndexTargets(
        string target,
        string newFilePath,
        bool expected)
    {
        string redirectionFilePath = await CreateRedirectionFileAsync(target);

        try
        {
            using var writer = new StringWriter();
            bool result = await RedirectTargetVerifier.WriteResultsAsync(
                writer,
                redirectionFilePath,
                _ => Task.FromResult<HttpStatusCode?>(HttpStatusCode.NotFound),
                new HashSet<string>([newFilePath], StringComparer.OrdinalIgnoreCase));

            Assert.Equal(expected, result);
            Assert.Equal(!expected, writer.ToString().Contains("returns 404", StringComparison.Ordinal));
        }
        finally
        {
            File.Delete(redirectionFilePath);
        }
    }

    [Fact]
    public async Task WriteResultsAsyncReturnsFalseForUnverifiableNewIndexTarget()
    {
        string redirectionFilePath = await CreateRedirectionFileAsync("/dotnet/classes");

        try
        {
            using var writer = new StringWriter();
            bool result = await RedirectTargetVerifier.WriteResultsAsync(
                writer,
                redirectionFilePath,
                _ => Task.FromResult<HttpStatusCode?>(null),
                new HashSet<string>(["docs/classes/index.md"], StringComparer.OrdinalIgnoreCase));

            Assert.False(result);
            Assert.Contains("Unable to verify 'redirect_url'", writer.ToString(), StringComparison.Ordinal);
        }
        finally
        {
            File.Delete(redirectionFilePath);
        }
    }

    [Fact]
    public async Task WriteResultsAsyncReturnsFalseFor404UrlWhenTargetIsNotNewlyIntroduced()
    {
        string redirectionFilePath = await CreateRedirectionFileAsync("/dotnet/new-file");

        try
        {
            using var writer = new StringWriter();
            bool result = await RedirectTargetVerifier.WriteResultsAsync(
                writer,
                redirectionFilePath,
                _ => Task.FromResult<HttpStatusCode?>(HttpStatusCode.NotFound),
                new HashSet<string>(["docs/other-file.md"], StringComparer.OrdinalIgnoreCase));

            Assert.False(result);
            Assert.Contains("returns 404", writer.ToString(), StringComparison.Ordinal);
        }
        finally
        {
            File.Delete(redirectionFilePath);
        }
    }

    [Fact]
    public async Task WriteResultsAsyncReturnsFalseForRedirectPathOutsideDocs()
    {
        string redirectionFilePath = await CreateRedirectionFileAsync("/dotnet/../new-file");

        try
        {
            using var writer = new StringWriter();
            bool result = await RedirectTargetVerifier.WriteResultsAsync(
                writer,
                redirectionFilePath,
                _ => Task.FromResult<HttpStatusCode?>(HttpStatusCode.NotFound),
                new HashSet<string>(["new-file.md"], StringComparer.OrdinalIgnoreCase));

            Assert.False(result);
            Assert.Contains("returns 404", writer.ToString(), StringComparison.Ordinal);
        }
        finally
        {
            File.Delete(redirectionFilePath);
        }
    }

    [Fact]
    public async Task WriteResultsAsyncReturnsFalseForMissingRedirectionFileWithFileAnnotation()
    {
        string redirectionFilePath = Path.Combine(Path.GetTempPath(), $"redirect-missing-{Guid.NewGuid():N}.json");
        using var writer = new StringWriter();

        bool result = await RedirectTargetVerifier.WriteResultsAsync(
            writer,
            redirectionFilePath,
            _ => Task.FromResult<HttpStatusCode?>(HttpStatusCode.OK));

        string output = writer.ToString();
        Assert.False(result);
        Assert.Contains("Redirection file", output, StringComparison.Ordinal);
        Assert.Contains(Path.GetFileName(redirectionFilePath), output, StringComparison.Ordinal);
    }

    private static async Task<string> CreateRedirectionFileAsync(string redirectUrl)
    {
        string content = $$"""
        {
          "redirections": [
            {
              "source_path": "docs/old.md",
              "redirect_url": "{{redirectUrl}}"
            }
          ]
        }
        """;

        return await CreateRedirectionFileWithContentAsync(content);
    }

    private static async Task<string> CreateRedirectionFileWithContentAsync(string content)
    {
        string filePath = Path.Combine(Path.GetTempPath(), $"redirect-{Guid.NewGuid():N}.json");

        await File.WriteAllTextAsync(filePath, content);
        return filePath;
    }

}
